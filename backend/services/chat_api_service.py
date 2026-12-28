from __future__ import annotations

import base64
import asyncio
import binascii
import logging
import mimetypes
from contextlib import aclosing, nullcontext, suppress
from dataclasses import dataclass, field, replace
from typing import Any, Callable, Mapping
from uuid import uuid4
from pathlib import Path
from datetime import UTC, datetime

from backend.agent.loop import AgentLoopSessionContext
from backend.agent.conversation_query_guard import (
    ConversationQueryClaim,
    conversation_query_guards,
)
from backend.api.models import ToolCallRecord
from backend.agent.execution_journal import execution_journal_owner
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.runtime import default_runtime
from backend.agent.run_context import RunContext
from backend.agent.turn_input import ScheduledInputCommand, TurnInputQueue
from backend.agent.state import AgentState
from backend.agent.context import ContextBuilder
from backend.async_cleanup import to_thread_cancel_safe
from backend.artifact.store import ArtifactStore
from backend.artifact.media import AUDIO_MEDIA_EXTENSIONS
from backend.attachments.references import QueueUploadReferenceError, attachment_ids_from_records
from backend.config import load_config
from backend.documents.service import ingest_uploaded_document
from backend.permissions.context import PermissionContext
from backend.owner_scope import canonical_workspace_root
from backend.services.workspace_service import parse_user_message_workspace_request

logger = logging.getLogger(__name__)
_REST_LIFECYCLE_CLEANUP_WAITERS: set[asyncio.Task[Any]] = set()


def _bind_rest_turn_input_owner(run_context: RunContext, repository: Any, conversation_id: str, metadata: dict[str, Any]) -> None:
    """Use the existing shared durable input queue for this actual REST owner."""
    from backend.ws.durable_user_queue import DurableUserMessageQueue

    store = None
    pending: list[ScheduledInputCommand] = []

    def accept(command: ScheduledInputCommand):
        nonlocal store
        context = run_context.context_builder
        command.data["_guardian_acceptance_order"] = context.guardian_evidence.reserve_order()
        if store is None:
            store = DurableUserMessageQueue(session_id="shared",
                root_dir=Path(repository._base_dir).parent / "user-message-queue" / "conversations", shared_inputs=True)
        queue = run_context.turn_input_queue
        item = queue.enqueue_command(command, target_message_id=queue.turn_id,
            before_publish=lambda _item: store.save({}, {}, {conversation_id: [*pending, command]}))
        if item is not None:
            pending.append(command)
        return item

    async def acknowledge(item):
        command = getattr(item, "original_command", None)
        if command is not None:
            for idx, existing in enumerate(pending):
                if existing is command or existing == command:
                    pending.pop(idx)
                    break
        if store is not None:
            snapshot = list(pending)
            await to_thread_cancel_safe(store.save, {}, {}, {conversation_id: snapshot})

    def close():
        if store is not None:
            try:
                if pending:
                    with suppress(Exception):
                        store.save({}, {}, {conversation_id: []})
                    pending.clear()
            finally:
                store.close()

    async def commit(*, boundary_input, history_start, history_end, capture_snapshot):
        item = boundary_input.consumed_steer
        if item is None:
            return
        command = item.original_command
        context = run_context.context_builder
        snapshot = capture_snapshot()
        admissions = dict(snapshot.get("turn_admissions") or {})
        admission = {
            "history_start": history_start, "history_end": history_end,
            "run_id": metadata["run_id"], "assistant_message_id": metadata["assistant_message_id"],
            "client_command_id": "", "client_queue_key": "",
        }
        admissions[item.user_message_id] = admission
        snapshot["turn_admissions"] = admissions
        committed = await to_thread_cancel_safe(
            repository.commit_turn_admission,
            conversation_id,
            user_message={
                "id": item.user_message_id, "role": "user", "content": command.public_content,
                "timestamp": datetime.now(UTC).isoformat(),
                "metadata": {"source": "scheduled_task", "scheduled_task_id": command.task_id,
                    "scheduled_run_id": command.scheduled_run_id},
                "steered": True, "steer_target_message_id": item.target_message_id,
            },
            context_snapshot=snapshot,
            expected_revision=run_context.conversation_revision,
        )
        if committed is None:
            raise RuntimeError("The conversation disappeared before its host input was saved")
        run_context.conversation_revision = committed.revision
        context.record_turn_admission(item.user_message_id, admission)

    run_context.accept_scheduled_input = accept
    run_context.acknowledge_consumed_turn_input = acknowledge
    run_context.close_turn_inputs = close
    metadata["commit_turn_admission"] = commit

ATTACHMENT_PREVIEW_CONTENT_CHARS = 2 * 1024 * 1024
GENERATED_IMAGE_MEDIA_TYPES = frozenset({"image/png", "image/jpeg", "image/webp", "image/gif"})
GENERATED_IMAGE_EXTENSIONS = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
}


@dataclass(frozen=True)
class AttachmentUploadContext:
    """Immutable owner snapshot reserved before an HTTP body is consumed."""

    session_id: str
    conversation_id: str
    conversation: Any
    workspace_root: Any | None
    artifact_store: Any
    attachment_store: Any
    release_upload: Callable[[], None] = field(
        repr=False,
        compare=False,
    )
    rollback_created_conversation: Callable[[], None] | None = field(
        default=None,
        repr=False,
        compare=False,
    )

    def release(self) -> None:
        self.release_upload()

    def rollback_if_created(self) -> None:
        if callable(self.rollback_created_conversation):
            with suppress(Exception):
                self.rollback_created_conversation()


class ChatApiServiceError(Exception):
    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


async def _owned_query_events(stream: Any, query_claim: ConversationQueryClaim):
    """Yield only claim-owned events and deterministically close the stream."""

    try:
        async for event in stream:
            if not conversation_query_guards().owns(query_claim):
                return
            yield event
    finally:
        with suppress(Exception):
            await stream.aclose()


async def run_rest_chat(
    *,
    message: str,
    max_iterations: int | None,
    bootstrap: Any,
    query_engine: QueryEngine | None,
    workspace_root: Any | None = None,
    permission_mode: str | None = None,
    conversation_id: str = "",
    run_id: str = "",
) -> dict[str, Any]:
    owner_id = f"{'scheduled' if run_id else 'rest'}:{run_id or id(query_engine)}"
    query_guards = conversation_query_guards()
    run_context = RunContext(turn_input_queue=TurnInputQueue())
    run_context.prepare_turn_owner()
    query_claim = query_guards.try_start(
        conversation_id,
        owner_id=owner_id,
        owner=run_context,
    )
    if query_claim is None:
        return {
            "reply": "(No reply)",
            "stopped_reason": "conversation_busy",
            "status": "failed",
            "errors": [
                "This conversation already has an active turn. Use steer/follow-up or wait for completion."
            ],
            "iterations": 0,
            "tool_calls": [],
        }
    bootstrap_waiters = getattr(bootstrap, "_lifecycle_cleanup_waiters", None) if bootstrap is not None else None
    cleanup_waiters: set[asyncio.Task[Any]] = (
        bootstrap_waiters if isinstance(bootstrap_waiters, set) else _REST_LIFECYCLE_CLEANUP_WAITERS
    )
    try:
        return await run_owned_rest_chat(
            message=message,
            max_iterations=max_iterations,
            bootstrap=bootstrap,
            query_engine=query_engine,
            workspace_root=workspace_root,
            permission_mode=permission_mode,
            conversation_id=conversation_id,
            run_id=run_id,
            query_claim=query_claim,
            run_context=run_context,
        )
    finally:
        if run_context.close_turn_inputs is not None:
            run_context.close_turn_inputs()
        query_guards.end_after_cleanup(
            query_claim, tasks=run_context.lifecycle_cleanup_tasks, waiters=cleanup_waiters,
        )


def _build_rest_permission_context(
    *,
    owner: Any | None,
    explicit_permission_mode: str | None,
    conversation_id: str,
    workspace_root: Path | None,
    source: str,
    config: Any,
    permission_checker: Any,
) -> PermissionContext:
    from backend.agent.plans import merge_plan_constraints, plan_path_for_snapshot
    from backend.app_server.turn_bridge import resolve_thread_policy
    from backend.config import get_config_requirements
    from backend.conversations.models import DEFAULT_CONVERSATION_PERMISSION_MODE
    from backend.permissions.approval_policy import ApprovalPolicy
    from backend.permissions.checker import normalize_permission_mode_token
    from backend.permissions.profiles import workspace_scope_for
    from backend.ws.permission_runtime import _managed_permission_projection
    from backend.ws.utils import normalize_permission_overrides, normalize_tool_patterns

    snapshot = getattr(owner, "context_snapshot", None) if owner is not None else None
    snapshot = snapshot if isinstance(snapshot, dict) else {}
    stored_policy = snapshot.get("app_server_policy")
    has_stored_app_policy = isinstance(stored_policy, dict) and (
        bool(str(stored_policy.get("sandbox_mode") or "").strip())
        or stored_policy.get("approval_policy") not in (None, "")
    )
    config_stack = getattr(config, "config_layer_stack", None)
    if owner is not None and explicit_permission_mode is None and has_stored_app_policy:
        effective_mode, approval_policy, sandbox_mode = resolve_thread_policy(
            {},
            existing_record=owner,
        )
        requirements = config_stack.requirements if config_stack is not None else get_config_requirements()
        effective_mode, violation = requirements.resolve_permission_mode(
            effective_mode,
            approval_policy=ApprovalPolicy.parse(approval_policy),
            sandbox_mode=sandbox_mode,
        )
        if violation is not None:
            raise violation
        requirements_source = str(
            requirements.source_for("allowed_approval_policies")
            or requirements.source_for("allowed_sandbox_modes")
            or ""
        )
    else:
        requested_mode = (
            explicit_permission_mode
            if explicit_permission_mode is not None
            else normalize_permission_mode_token(
                str(getattr(owner, "permission_mode", DEFAULT_CONVERSATION_PERMISSION_MODE) or DEFAULT_CONVERSATION_PERMISSION_MODE)
            )
        )
        configured_policy = getattr(getattr(config, "permissions", None), "approval_policy", None)
        effective_mode, approval_policy, sandbox_mode, requirements_source = _managed_permission_projection(
            requested_mode,
            configured_policy,
            config_stack=config_stack,
        )

    deny_rules = normalize_tool_patterns(getattr(owner, "permission_deny_rules", [])) if owner is not None else []
    overrides = normalize_permission_overrides(getattr(owner, "permission_overrides", {})) if owner is not None else {}
    scope = workspace_scope_for(
        workspace_root=getattr(owner, "workspace_root", "") if owner is not None else (str(workspace_root) if workspace_root is not None else ""),
        worktree_path=getattr(owner, "worktree_path", "") if owner is not None else "",
    )
    plan_root = (getattr(owner, "workspace_root", "") if owner is not None else "") or (
        str(workspace_root) if workspace_root is not None else None
    )
    plan_path = plan_path_for_snapshot(snapshot, plan_root) if effective_mode == "plan" and owner is not None else None
    constraints = merge_plan_constraints({}, plan_path)
    previous_mode = str(getattr(owner, "permission_previous_mode", "") or "").strip() if owner is not None else ""
    resolved_owner_id = str(getattr(owner, "id", "") or conversation_id or "").strip()
    return replace(
        permission_checker.build_context(
            mode=effective_mode,
            session_overrides=overrides,
            tool_deny_rules=deny_rules,
            filesystem_constraints=constraints,
            workspace_scope=scope,
            source=source,
            pre_plan_mode=previous_mode or None,
            approval_policy=approval_policy,
            sandbox_mode=sandbox_mode,
            requirements_source=requirements_source,
        ),
        conversation_id=resolved_owner_id,
        workspace_root=workspace_root,
    )


async def run_owned_rest_chat(
    *,
    message: str,
    max_iterations: int | None,
    bootstrap: Any,
    query_engine: QueryEngine | None,
    workspace_root: Any | None = None,
    permission_mode: str | None = None,
    conversation_id: str = "",
    run_id: str = "",
    query_claim: ConversationQueryClaim,
    run_context: RunContext,
    conversation_snapshot: dict[str, Any] | None = None,
    automation_kind: str | None = None,
    notification_policy: str | None = None,
    turn_trigger: str | None = None,
    model_selection: dict[str, str] | None = None,
    extra_metadata: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    if conversation_id:
        active_claim = conversation_query_guards().active_claim(conversation_id)
        if active_claim != query_claim:
            raise RuntimeError("The REST turn does not own the active conversation query generation.")
        conversation_query_guards().bind_owner(query_claim, run_context)
    if run_context.turn_input_queue is None:
        run_context.turn_input_queue = TurnInputQueue()
    if run_context.turn_terminal_receipt is None:
        run_context.prepare_turn_owner()
    from backend.config_requirements import RequirementViolation
    from backend.permissions.checker import normalize_permission_mode_token

    explicit_permission_mode: str | None = None
    if permission_mode is not None:
        normalized_permission_mode = str(permission_mode).strip().lower()
        if normalized_permission_mode == "auto_approve":
            normalized_permission_mode = "auto"
        try:
            explicit_permission_mode = normalize_permission_mode_token(
                normalized_permission_mode
            )
        except ValueError as exc:
            return {
                "reply": "(No reply)",
                "stopped_reason": "invalid_permission_mode",
                "status": "failed",
                "errors": [str(exc)],
                "iterations": 0,
                "tool_calls": [],
            }
    owner = None
    if conversation_id:
        from backend.conversations.repository import ConversationRepository

        repository = run_context.conversation_repository or ConversationRepository()
        run_context.conversation_repository = repository
        owner = await to_thread_cancel_safe(repository.get_conversation, conversation_id)
        if owner is not None:
            if conversation_snapshot is None:
                conversation_snapshot = owner.context_snapshot
            if run_context.conversation_revision is None:
                run_context.conversation_revision = owner.revision
        if owner is not None and workspace_root is None:
            owner = await to_thread_cancel_safe(
                repository.bind_execution_cwd,
                owner.id,
                owner.execution_cwd or str(Path.cwd()),
            )
            workspace_root = Path(owner.execution_cwd)
    config = load_config(cwd=workspace_root)
    if owner is not None and automation_kind == "heartbeat" and owner.model_selection:
        selection = {key: value for key, value in owner.model_selection.items() if key in {"provider", "model", "reasoning_effort"}}
        config = replace(config, llm=replace(config.llm, **selection))
    elif model_selection and (automation_kind == "cron" or automation_kind is None):
        selection = {key: value for key, value in model_selection.items() if key in {"provider", "model", "reasoning_effort"} and value}
        if selection:
            config = replace(config, llm=replace(config.llm, **selection))
            if owner is not None:
                updated_owner = await to_thread_cancel_safe(
                    repository.update_model_selection,
                    owner.id,
                    provider=config.llm.provider,
                    model=config.llm.model,
                    reasoning_effort=config.llm.reasoning_effort,
                    selection_mode="model",
                )
                if updated_owner is not None:
                    owner = updated_owner
                    run_context.conversation_revision = owner.revision
    run_context.active_final_output_json_schema = config.model_request_policy.final_output_json_schema if config.model_request_policy is not None else None

    artifact_store = ArtifactStore()
    if owner is not None and not owner.workspace_root and not owner.projectless_output_dir:
        from backend.services.tool_registry_factory import get_attachment_store

        get_attachment_store().share_for_conversation(owner.id, owner.id, owner.execution_cwd, source_workspace_root="")
        artifact_store.share_for_conversation(owner.id, owner.id, owner.execution_cwd, source_workspace_root="")
    mcp_manager = getattr(bootstrap, "mcp_manager", None)
    ensure_mcp_manager = getattr(bootstrap, "ensure_mcp_manager", None)
    if callable(ensure_mcp_manager):
        mcp_manager = await ensure_mcp_manager(workspace_root)
    iter_connected_mcp = getattr(mcp_manager, "iter_connected_clients", None)
    connected_mcp_servers = [
        str(name)
        for name, _client in (
            iter_connected_mcp() if callable(iter_connected_mcp) else []
        )
        if str(name).strip()
    ]
    tool_registry = bootstrap.create_tool_registry(
        artifact_store,
        workspace_root=workspace_root,
        config=config,
        mcp_manager=mcp_manager,
    )
    permission_checker = bootstrap.create_permission_checker(
        config=config,
        workspace_root=workspace_root,
    )

    try:
        llm = bootstrap.create_llm(config=config)
    except Exception as exc:
        error_message = f"LLM initialization failed: {exc}"
        return {
            "reply": "(No reply)",
            "stopped_reason": "api_error",
            "status": "failed",
            "errors": [error_message],
            "iterations": 0,
            "tool_calls": [],
        }

    error_messages: list[str] = []
    stopped_reason = "completed"
    terminal_status = "completed"
    configured_max_iterations = (
        max(0, int(max_iterations))
        if max_iterations is not None
        else max(0, int(getattr(config.agent, "max_iterations", 0) or 0))
    )
    state = AgentState(user_message=message, max_iterations=configured_max_iterations)
    agent_settings = (
        replace(config.agent, max_iterations=configured_max_iterations)
        if max_iterations is not None
        else config.agent
    )

    journal_turn_id = str(run_id or uuid4().hex)
    journal_owner = execution_journal_owner(
        "main",
        conversation_id or "rest",
        journal_turn_id,
    )
    agent_runtime = run_context.agent_runtime or default_runtime()
    session_id = f"scheduled_{run_id}" if run_id else "rest_api"
    if run_context.execution_journal is None:
        run_context.execution_journal = agent_runtime.execution_journal(journal_owner)
    run_context.mcp_manager = mcp_manager
    run_context.environment_manager = getattr(bootstrap, "environment_manager", None)
    run_context.session_source = "automation" if run_id else "rest"
    if run_context.environment_manager is not None and owner is not None:
        store_identity = await asyncio.to_thread(repository.store_instance_id)
        run_context.environment_thread_runtime = bootstrap.ws_manager.execution_contexts.thread_runtime(
            store_identity, conversation_id)
    run_context.agent_runtime = agent_runtime
    run_context.cost_session_id = session_id
    run_context.requires_explicit_workspace = bool(workspace_root)
    run_context.connected_mcp_servers = tuple(connected_mcp_servers)
    from backend.agent.turn_input import user_input_origin_from_trigger

    if run_context.permission_context_provider is not None:
        effective_permission_context = run_context.permission_context_provider()
    else:
        try:
            effective_permission_context = _build_rest_permission_context(
                owner=owner,
                explicit_permission_mode=explicit_permission_mode,
                conversation_id=conversation_id,
                workspace_root=Path(workspace_root) if workspace_root is not None else None,
                source="scheduled_task" if run_id else "rest_api",
                config=config,
                permission_checker=permission_checker,
            )
        except RequirementViolation as exc:
            return {
                "reply": "(No reply)",
                "stopped_reason": "permission_requirement_violation",
                "status": "failed",
                "errors": [str(exc)],
                "iterations": 0,
                "tool_calls": [],
            }

    runtime = AgentLoopSessionContext(
        permission_context=effective_permission_context,
        workspace_root=workspace_root,
        session_id=session_id,
        metadata={
            "source": "scheduled_task" if run_id else "rest_api",
            "conversation_id": conversation_id,
            **({"agent_mode": owner.agent_mode} if owner is not None else {}),
            "run_id": run_id,
            "assistant_message_id": (
                f"assistant_schedule_{run_id}" if run_id else f"assistant_rest_{journal_turn_id}"
            ),
            "user_message_id": f"schedule_{run_id}" if run_id else "",
            "automation_kind": automation_kind,
            "notification_policy": notification_policy,
            "input_origin": user_input_origin_from_trigger(turn_trigger),
            **({"_source_responses_metadata": {"turn_trigger": turn_trigger}} if turn_trigger is not None else {}),
            **({"projectless_context": {
                "cwd": str(workspace_root), "output_directory": owner.projectless_output_dir,
                "browser_root": owner.projectless_browser_root,
            }} if owner is not None and not owner.workspace_root and owner.projectless_output_dir else {}),
            **(dict(extra_metadata) if isinstance(extra_metadata, Mapping) else {}),
        },
        run_context=run_context,
    )
    state.conversation_id = conversation_id
    context_builder = None
    if conversation_snapshot is not None:
        context_builder = ContextBuilder(
            token_budget=config.token_budget,
            agent_settings=agent_settings,
            llm=llm,
            workspace_root=workspace_root,
            base_instructions=config.base_instructions,
            developer_instructions=config.developer_instructions,
        )
        context_builder.load_snapshot(conversation_snapshot)
    if owner is not None:
        _bind_rest_turn_input_owner(run_context, repository, conversation_id, runtime.metadata)
    engine = query_engine or QueryEngine()
    session = AgentSession(
            llm=llm,
            tool_registry=tool_registry,
            artifact_store=artifact_store,
            owns_artifact_store=True,
            permission_checker=permission_checker,
            agent_settings=agent_settings,
            token_budget=config.token_budget,
            context_builder=context_builder,
            lifecycle_cleanup_tasks=run_context.lifecycle_cleanup_tasks,
    )
    stream = engine.submit(QuerySubmission(
        user_message=message,
        session=session,
        state=state,
        runtime=runtime,
    ))
    async with aclosing(session):
        async for event in _owned_query_events(stream, query_claim):
            if event.type == "error":
                stopped_reason = event.data.get("error_type", "api")
                message_text = str(event.data.get("message") or "").strip()
                if message_text:
                    error_messages.append(message_text)
            elif event.type == "done":
                status = str(event.data.get("status") or "completed")
                terminal_status = status if status in {"completed", "partial", "cancelled", "failed"} else "failed"
                if status == "completed":
                    stopped_reason = "completed"
                elif stopped_reason == "completed":
                    stopped_reason = str(event.data.get("reason") or status)

    if state.stopped_reason:
        stopped_reason = state.stopped_reason
    if state.terminal_status:
        terminal_status = state.terminal_status

    if not conversation_query_guards().owns(query_claim):
        return {
            "reply": "(No reply)",
            "stopped_reason": "conversation_ownership_lost",
            "status": "cancelled",
            "errors": ["The conversation turn no longer owns the active query generation."],
            "iterations": state.iterations,
            "tool_calls": [],
        }

    return {
        "reply": state.reply,
        "stopped_reason": stopped_reason,
        "status": terminal_status,
        "errors": error_messages,
        "iterations": state.iterations,
        **run_context.lifecycle_cleanup_evidence(),
        "tool_calls": [
            ToolCallRecord.from_internal(tool_call).model_dump()
            for tool_call in state.tool_calls
            if not tool_call.private_model_only
        ],
        **({"context_snapshot": context_builder.export_snapshot()} if context_builder is not None else {}),
    }


def reserve_attachment_upload_context(
    *,
    session_id: str,
    conversation_id: str = "",
    workspace_root: str = "",
    ws_manager: Any,
    attachment_store: Any,
) -> AttachmentUploadContext:
    session = ws_manager.get_session(session_id)
    if session is None:
        raise ChatApiServiceError(404, f"Session '{session_id}' is not connected.")

    with session._attachment_upload_lock:
        requested_id = str(conversation_id or "").strip()
        conversation = None
        created_new_conversation = False
        previous_active_id = session.active_conversation_id
        if requested_id:
            conversation = session.conversation_repo.get_conversation(requested_id)
            if conversation is None or conversation.archived:
                raise ChatApiServiceError(404, "The target conversation is not available.")
        else:
            active_id = str(session.active_conversation_id or "").strip()
            if active_id:
                conversation = session.conversation_repo.get_conversation(active_id)
                if conversation is not None and conversation.archived:
                    conversation = None
            if conversation is None:
                creation_workspace = ""
                if workspace_root:
                    workspace = parse_user_message_workspace_request(workspace_root)
                    if workspace.error_event is not None:
                        raise ChatApiServiceError(400, workspace.error_event.data["message"])
                    creation_workspace = str(workspace.project_path)
                conversation = session.conversation_repo.create_conversation(
                    workspace_root=creation_workspace,
                )
                created_new_conversation = True
                session.active_conversation_id = conversation.id

        fixed_conversation_id = conversation.id

        def _rollback_orphan_conversation() -> None:
            if not created_new_conversation:
                return
            with session._attachment_upload_lock:
                current = session.conversation_repo.get_conversation(fixed_conversation_id)
                if current is not None and not getattr(current, "transcript", None):
                    delete_fn = getattr(session.conversation_repo, "delete_conversation", None)
                    if callable(delete_fn):
                        with suppress(Exception):
                            delete_fn(fixed_conversation_id)
                if session.active_conversation_id == fixed_conversation_id:
                    session.active_conversation_id = previous_active_id

        try:
            conversation = session.session_lifecycle.bind_execution_for_operation(conversation)
            owner_workspace_root = session.session_lifecycle.workspace_root_for_conversation(conversation)
            if workspace_root and canonical_workspace_root(workspace_root) != canonical_workspace_root(owner_workspace_root):
                raise ChatApiServiceError(409, "The target conversation belongs to another workspace.")
            upload_token = ws_manager.reserve_attachment_upload(fixed_conversation_id)
            if upload_token is None:
                raise ChatApiServiceError(
                    409,
                    "The target conversation is being deleted; retry the upload after it settles.",
                )
        except BaseException:
            _rollback_orphan_conversation()
            raise
        return AttachmentUploadContext(
            session_id=session_id,
            conversation_id=fixed_conversation_id,
            conversation=conversation,
            workspace_root=owner_workspace_root,
            artifact_store=session.artifact_store,
            attachment_store=attachment_store,
            release_upload=lambda: ws_manager.release_attachment_upload(upload_token),
            rollback_created_conversation=_rollback_orphan_conversation if created_new_conversation else None,
        )


def upload_document_payload(
    *,
    context: AttachmentUploadContext,
    file_name: str | None,
    raw_content: bytes,
    source_path: str = "",
) -> dict[str, Any]:
    conversation_id = context.conversation_id
    workspace_root = context.workspace_root

    try:
        result = ingest_uploaded_document(
            file_name=file_name or "upload.txt",
            raw_content=raw_content,
            artifact_store=context.artifact_store,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
        )
    except ValueError as exc:
        context.rollback_if_created()
        raise ChatApiServiceError(400, str(exc)) from exc
    except Exception as exc:
        context.rollback_if_created()
        logger.exception("Failed to ingest uploaded document '%s': %s", file_name, exc)
        raise ChatApiServiceError(500, "Failed to ingest uploaded document.") from exc

    attachment = result.attachment.to_dict()
    if source_path:
        attachment["source_path"] = source_path
    if conversation_id:
        from backend.attachments.materializer import materialize_conversation_attachment

        native_data = str(attachment.get("data") or "")
        persisted_attachment = dict(attachment)
        persisted_attachment.pop("data", None)
        staged_local: Path | None = None

        def _cleanup_failed_upload() -> None:
            if staged_local is not None:
                with suppress(OSError):
                    Path(staged_local).unlink(missing_ok=True)
            if context.artifact_store is not None and callable(getattr(context.artifact_store, "delete_one", None)):
                with suppress(Exception):
                    context.artifact_store.delete_one(
                        result.artifact_id,
                        conversation_id=conversation_id,
                        workspace_root=str(workspace_root or ""),
                    )
            context.rollback_if_created()

        try:
            staged_local = materialize_conversation_attachment(
                persisted_attachment,
                conversation_id=conversation_id,
                workspace_root=workspace_root,
                raw_bytes=raw_content,
            )
        except Exception as exc:
            _cleanup_failed_upload()
            logger.exception("Failed to stage uploaded attachment '%s': %s", file_name, exc)
            raise ChatApiServiceError(500, "Failed to stage uploaded attachment.") from exc
        if staged_local is None:
            _cleanup_failed_upload()
            raise ChatApiServiceError(500, "Failed to stage uploaded attachment.")
        attachment["local_path"] = str(staged_local)
        attachment["path"] = str(staged_local)
        try:
            context.attachment_store.save(
                artifact_id=result.artifact_id,
                content=result.full_text,
                metadata={
                    "conversation_id": conversation_id,
                    "workspace_root": str(workspace_root or ""),
                    "draft": True,
                    "attachment": persisted_attachment,
                },
                native_data=native_data,
            )
        except ValueError as exc:
            _cleanup_failed_upload()
            logger.info("Rejected uploaded attachment '%s': %s", file_name, exc)
            status_code = 413 if "exceeds the" in str(exc).lower() else 400
            raise ChatApiServiceError(status_code, str(exc)) from exc
        except OSError as exc:
            _cleanup_failed_upload()
            logger.exception("Failed to persist uploaded attachment '%s': %s", file_name, exc)
            raise ChatApiServiceError(500, "Failed to persist uploaded attachment.") from exc
        except BaseException:
            _cleanup_failed_upload()
            raise

    # The binary body already crossed the HTTP upload boundary and is stored in
    # AttachmentStore. Keep the WebSocket payload reference-only so a PDF or
    # image can never be serialized into a client command frame.
    client_attachment = dict(attachment)
    client_attachment.pop("data", None)

    return {
        "conversation_id": conversation_id,
        "file_name": result.file_name,
        "doc_id": result.doc_id,
        "artifact_id": result.artifact_id,
        "attachment": client_attachment,
    }


def transcript_attachment_ids(transcript: Any) -> set[str]:
    """Collect every attachment artifact_id referenced in a conversation transcript."""
    referenced: set[str] = set()
    if not isinstance(transcript, list):
        return referenced
    for message in transcript:
        if not isinstance(message, dict):
            continue
        for key in ("attachmentRefs", "attachments"):
            referenced.update(attachment_ids_from_records(message.get(key)))
    return referenced


def queued_attachment_ids(session: Any, conversation_id: str, *, release_message_id: str = "", artifact_id: str = "") -> set[str]:
    """Include pending, claimed, steering, and temporarily removed queued inputs."""
    referenced: set[str] = set()
    if not conversation_id:
        return referenced
    queue = getattr(getattr(session, "run_manager", None), "durable_queue", None)
    if queue is not None:
        return queue.referenced_attachment_ids(conversation_id, release_message_id=release_message_id, artifact_id=artifact_id)
    sessions: list[Any] = [session] if session is not None else []
    ws_manager = getattr(session, "ws_manager", None) if session is not None else None
    if ws_manager is not None and callable(getattr(ws_manager, "resource_sessions", None)):
        for peer in ws_manager.resource_sessions():
            if peer not in sessions:
                sessions.append(peer)
    for owner in sessions:
        run_manager = getattr(owner, "run_manager", None)
        snapshot_fn = getattr(run_manager, "queued_user_message_snapshot", None)
        if not callable(snapshot_fn):
            continue
        try:
            rows = snapshot_fn(conversation_id)
        except Exception:
            continue
        for row in rows or ():
            if isinstance(row, dict):
                referenced.update(attachment_ids_from_records(row.get("attachments")))
    return referenced


def cleanup_unreferenced_attachments(
    session: Any,
    conversation_id: str,
    candidate_ids: set[str] | list[str] | tuple[str, ...],
    *,
    workspace_root: str = "",
) -> int:
    """Delete candidate attachments no longer referenced by transcript or queued inputs."""
    clean_ids = {str(aid or "").strip() for aid in candidate_ids if str(aid or "").strip()}
    if not clean_ids or session is None or not conversation_id:
        return 0
    attachment_store = getattr(session, "attachment_store", None)
    if attachment_store is None or not callable(getattr(attachment_store, "delete_one", None)):
        return 0
    guard = getattr(getattr(session, "run_manager", None), "attachment_guard", nullcontext)
    with guard():
        return _cleanup_unreferenced_attachments(session, conversation_id, clean_ids, workspace_root, attachment_store)


def _cleanup_unreferenced_attachments(session: Any, conversation_id: str, clean_ids: set[str],
                                       workspace_root: str, attachment_store: Any) -> int:
    try:
        protected = queued_attachment_ids(session, conversation_id)
    except QueueUploadReferenceError as exc:
        logger.warning("Skipping attachment cleanup: %s", exc)
        return 0
    repo = getattr(session, "conversation_repo", None)
    if repo is not None:
        conversation = repo.get_conversation(conversation_id)
        if conversation is not None:
            protected.update(transcript_attachment_ids(getattr(conversation, "transcript", [])))
            if not workspace_root:
                lifecycle = getattr(session, "session_lifecycle", None)
                if lifecycle is not None and callable(getattr(lifecycle, "workspace_root_for_conversation", None)):
                    workspace_root = str(lifecycle.workspace_root_for_conversation(conversation) or "")
    artifact_store = getattr(session, "artifact_store", None)
    removed = 0
    for aid in clean_ids - protected:
        try:
            if attachment_store.delete_one(
                aid,
                conversation_id=conversation_id,
                workspace_root=workspace_root,
            ):
                removed += 1
        except Exception:
            logger.debug("Failed to delete orphaned attachment %s", aid, exc_info=True)
        if artifact_store is not None and callable(getattr(artifact_store, "delete_one", None)):
            try:
                artifact_store.delete_one(
                    aid,
                    conversation_id=conversation_id,
                    workspace_root=workspace_root,
                )
            except Exception:
                logger.debug("Failed to delete companion artifact %s", aid, exc_info=True)
    return removed


def delete_uploaded_attachment_payload(
    *,
    session_id: str,
    conversation_id: str,
    artifact_id: str,
    workspace_root: str = "",
    queued_message_id: str = "",
    ws_manager: Any,
    attachment_store: Any,
) -> dict[str, Any]:
    """Delete one unreferenced or draft uploaded attachment for a connected session."""
    session = ws_manager.get_session(session_id)
    if session is None:
        raise ChatApiServiceError(404, f"Session '{session_id}' is not connected.")
    fixed_conversation_id = str(conversation_id or "").strip()
    if not fixed_conversation_id:
        raise ChatApiServiceError(400, "conversation_id is required.")
    clean_artifact_id = str(artifact_id or "").strip()
    if not clean_artifact_id:
        raise ChatApiServiceError(400, "artifact_id is required.")
    guard = getattr(getattr(session, "run_manager", None), "attachment_guard", nullcontext)
    with guard():
        # An inflight input can finish and move into history while DELETE waits.
        # Read the transcript only after excluding any such handoff.
        conversation = session.conversation_repo.get_conversation(fixed_conversation_id)
        if conversation is None or bool(getattr(conversation, "archived", False)):
            raise ChatApiServiceError(404, "The attachment conversation is not available.")
        owner_workspace_root = str(
            session.session_lifecycle.workspace_root_for_conversation(conversation) or ""
        )
        if workspace_root and canonical_workspace_root(workspace_root) != canonical_workspace_root(owner_workspace_root):
            raise ChatApiServiceError(409, "The target conversation belongs to another workspace.")
        if clean_artifact_id in transcript_attachment_ids(getattr(conversation, "transcript", [])):
            return {
                "deleted": False,
                "artifact_id": clean_artifact_id,
                "conversation_id": fixed_conversation_id,
                "reason": "referenced_in_transcript",
            }
        try:
            protected = queued_attachment_ids(session, fixed_conversation_id,
                release_message_id=queued_message_id, artifact_id=clean_artifact_id)
        except QueueUploadReferenceError as exc:
            raise ChatApiServiceError(503, str(exc)) from exc
        if clean_artifact_id in protected:
            return {
                "deleted": False,
                "artifact_id": clean_artifact_id,
                "conversation_id": fixed_conversation_id,
                "reason": "referenced_in_queue",
            }
        deleted = attachment_store.delete_one(
            clean_artifact_id,
            conversation_id=fixed_conversation_id,
            workspace_root=owner_workspace_root,
        )
        artifact_store = getattr(session, "artifact_store", None)
        if artifact_store is not None and callable(getattr(artifact_store, "delete_one", None)):
            with suppress(Exception):
                artifact_store.delete_one(
                    clean_artifact_id,
                    conversation_id=fixed_conversation_id,
                    workspace_root=owner_workspace_root,
                )
    return {
        "deleted": bool(deleted),
        "artifact_id": clean_artifact_id,
        "conversation_id": fixed_conversation_id,
    }


def _session_attachment_payload(
    *,
    session_id: str,
    conversation_id: str,
    artifact_id: str,
    ws_manager: Any,
    attachment_store: Any,
) -> tuple[dict[str, Any], dict[str, Any], str, str]:
    session = ws_manager.get_session(session_id)
    if session is None:
        raise ChatApiServiceError(404, f"Session '{session_id}' is not connected.")
    fixed_conversation_id = str(conversation_id or "").strip()
    if not fixed_conversation_id:
        raise ChatApiServiceError(400, "conversation_id is required.")
    conversation = session.conversation_repo.get_conversation(fixed_conversation_id)
    # Archived threads remain viewable in read-only preview (Codex 548889/407859 parity):
    # allow owner-scoped read of uploaded attachment previews and raw bytes without
    # unarchiving or mutating the thread. Upload/delete endpoints stay blocked for archived threads.
    if conversation is None:
        raise ChatApiServiceError(404, "The attachment conversation is not available.")
    workspace_root = str(
        session.session_lifecycle.workspace_root_for_conversation(conversation) or ""
    )
    payload = attachment_store.get_payload(
        artifact_id,
        conversation_id=fixed_conversation_id,
        workspace_root=workspace_root,
    )
    if payload is None:
        raise ChatApiServiceError(404, "Attachment was not found in this conversation.")
    metadata = payload.get("metadata")
    attachment = metadata.get("attachment") if isinstance(metadata, dict) else None
    if not isinstance(attachment, dict):
        raise ChatApiServiceError(404, "The requested artifact is not an uploaded attachment.")
    return payload, attachment, fixed_conversation_id, workspace_root


def attachment_preview_payload(
    *,
    session_id: str,
    conversation_id: str,
    artifact_id: str,
    ws_manager: Any,
    attachment_store: Any,
) -> dict[str, Any]:
    payload, attachment, conversation_id, _ = _session_attachment_payload(
        session_id=session_id,
        conversation_id=conversation_id,
        artifact_id=artifact_id,
        ws_manager=ws_manager,
        attachment_store=attachment_store,
    )
    content = str(payload.get("content") or "")
    visible_content = content[:ATTACHMENT_PREVIEW_CONTENT_CHARS]
    native_data = payload.get("native_data")
    has_native = isinstance(native_data, str) and bool(native_data)
    return {
        "artifact_id": str(payload.get("artifact_id") or artifact_id),
        "conversation_id": conversation_id,
        "file_name": str(attachment.get("file_name") or attachment.get("title") or "Attachment"),
        "media_type": str(attachment.get("media_type") or "text/plain"),
        "kind": str(attachment.get("kind") or "document"),
        "size_bytes": int(attachment.get("size_bytes") or 0),
        "summary": str(attachment.get("summary") or ""),
        "parse_error": str(attachment.get("parse_error") or ""),
        "parse_warning": str(attachment.get("parse_warning") or ""),
        "content": visible_content,
        "content_chars": len(content),
        "truncated": len(visible_content) < len(content),
        "has_native": has_native,
    }


def attachment_native_payload(
    *,
    session_id: str,
    conversation_id: str,
    artifact_id: str,
    ws_manager: Any,
    attachment_store: Any,
) -> tuple[bytes, str, str]:
    payload, attachment, _, _ = _session_attachment_payload(
        session_id=session_id,
        conversation_id=conversation_id,
        artifact_id=artifact_id,
        ws_manager=ws_manager,
        attachment_store=attachment_store,
    )
    native_data = payload.get("native_data")
    if not isinstance(native_data, str) or not native_data:
        raise ChatApiServiceError(404, "The original file is not available for this attachment. Upload it again to restore the original.")
    try:
        content = base64.b64decode(native_data, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise ChatApiServiceError(500, "The stored attachment body is invalid.") from exc
    return (
        content,
        str(attachment.get("media_type") or "application/octet-stream"),
        str(attachment.get("file_name") or "attachment"),
    )


def generated_artifact_native_payload(
    *,
    session_id: str,
    conversation_id: str,
    artifact_id: str,
    ws_manager: Any,
) -> tuple[bytes, str, str]:
    """Return one owner-scoped binary artifact without WebSocket binary bodies."""

    session = ws_manager.get_session(session_id)
    if session is None:
        raise ChatApiServiceError(404, f"Session '{session_id}' is not connected.")
    fixed_conversation_id = str(conversation_id or "").strip()
    if not fixed_conversation_id:
        raise ChatApiServiceError(400, "conversation_id is required.")
    conversation = session.conversation_repo.get_conversation(fixed_conversation_id)
    if conversation is None:
        raise ChatApiServiceError(404, "The artifact conversation is not available.")

    artifact_store = getattr(session, "artifact_store", None)
    if artifact_store is None:
        raise ChatApiServiceError(500, "The artifact store is unavailable.")
    workspace_root = str(
        session.session_lifecycle.workspace_root_for_conversation(conversation) or ""
    )
    content = artifact_store.get(
        artifact_id,
        conversation_id=fixed_conversation_id,
        workspace_root=workspace_root,
    )
    meta = artifact_store.get_meta(
        artifact_id,
        conversation_id=fixed_conversation_id,
        workspace_root=workspace_root,
    )
    if content is None or meta is None:
        raise ChatApiServiceError(404, "Generated image was not found in this conversation.")

    media_type = str(getattr(meta, "media_type", "") or "").split(";", 1)[0].strip().lower()
    if media_type == "image/jpg":
        media_type = "image/jpeg"
    if meta.type == "mcp_resource" and media_type:
        try:
            body = base64.b64decode(content, validate=True)
        except (ValueError, binascii.Error) as exc:
            raise ChatApiServiceError(500, "The stored MCP resource body is invalid.") from exc
        extension = mimetypes.guess_extension(media_type) or ".bin"
        return body, media_type, f"mcp-resource-{artifact_id}{extension}"
    if meta.type == "audio" and media_type in AUDIO_MEDIA_EXTENSIONS:
        try:
            body = base64.b64decode(content, validate=True)
        except (ValueError, binascii.Error) as exc:
            raise ChatApiServiceError(500, "The stored audio body is invalid.") from exc
        return body, media_type, f"generated-{artifact_id}.{AUDIO_MEDIA_EXTENSIONS[media_type]}"
    if getattr(meta, "type", "") != "image" or media_type not in GENERATED_IMAGE_MEDIA_TYPES:
        raise ChatApiServiceError(415, "The requested artifact is not a supported generated image.")
    try:
        body = base64.b64decode(str(content or "").strip(), validate=True)
    except (ValueError, binascii.Error) as exc:
        raise ChatApiServiceError(500, "The stored generated image body is invalid.") from exc
    if not body:
        raise ChatApiServiceError(500, "The stored generated image body is empty.")

    valid_magic = (
        len(body) >= 12 and body.startswith(b"RIFF") and body[8:12] == b"WEBP"
        if media_type == "image/webp"
        else body.startswith(b"\x89PNG\r\n\x1a\n")
        if media_type == "image/png"
        else body.startswith(b"\xff\xd8\xff")
        if media_type == "image/jpeg"
        else body.startswith((b"GIF87a", b"GIF89a"))
    )
    if not valid_magic:
        raise ChatApiServiceError(500, "The stored generated image does not match its media type.")

    extension = GENERATED_IMAGE_EXTENSIONS[media_type]
    return body, media_type, f"generated-{artifact_id}.{extension}"
