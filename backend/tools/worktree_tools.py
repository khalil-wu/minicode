"""
Git Worktree 工具（参考 Claude Code 的 worktree 支持）。
"""

from __future__ import annotations

from backend.async_cleanup import to_thread_cancel_safe

import asyncio
import concurrent.futures
from copy import copy, deepcopy
from dataclasses import dataclass, replace as dataclass_replace
import json
import subprocess
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema

if TYPE_CHECKING:
    from backend.permissions.context import ToolExecutionContext

# Conversation metadata owns durable hook registrations. Standalone callers
# without a conversation repository retain their process-local ownership.
_HOOK_CREATED_WORKTREES: set[str] = set()

_MANAGED_WORKTREE_MAX_OPERATIONS = 64
_MANAGED_WORKTREE_OPERATION_TTL_SECONDS = 3600.0
_MANAGED_WORKTREE_MAX_ARGUMENTS_BYTES = 1024
_MANAGED_WORKTREE_MAX_REVISION_BYTES = 128
_MANAGED_WORKTREE_MAX_OUTPUT_BYTES = 999
_MANAGED_WORKTREE_MAX_LIST_ENTRY_BYTES = 650


@dataclass
class _ManagedWorktreeOperation:
    operation_id: str
    thread_id: str
    started_monotonic: float
    result: dict[str, Any] | None = None
    error: str | None = None
    task: asyncio.Task[Any] | None = None

    @property
    def is_pending(self) -> bool:
        return self.result is None and self.error is None


class _ManagedWorktreeOperationRegistry:
    """Bounded process-local registry mirroring `codex-rs/tui/src/managed_worktree_tools.rs`."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._operations: dict[str, _ManagedWorktreeOperation] = {}

    def _prune_locked(self, now: float) -> None:
        expired = [
            op_id
            for op_id, op in self._operations.items()
            if not op.is_pending and (now - op.started_monotonic) >= _MANAGED_WORKTREE_OPERATION_TTL_SECONDS
        ]
        for op_id in expired:
            self._operations.pop(op_id, None)

    def create_pending(self, thread_id: str) -> tuple[str | None, str | None, str | None]:
        """Return `(existing_inflight_id, new_operation_id, error_message)`."""
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now)
            for op_id, op in self._operations.items():
                if op.thread_id == thread_id and op.is_pending:
                    return op_id, None, None
            if len(self._operations) >= _MANAGED_WORKTREE_MAX_OPERATIONS:
                return None, None, "Too many worktree operations; inspect existing checkouts first"
            operation_id = str(uuid4())
            self._operations[operation_id] = _ManagedWorktreeOperation(
                operation_id=operation_id,
                thread_id=thread_id,
                started_monotonic=now,
            )
            return None, operation_id, None

    def attach_task(self, operation_id: str, task: asyncio.Task[Any]) -> None:
        with self._lock:
            op = self._operations.get(operation_id)
            if op is not None:
                op.task = task

    def settle(
        self,
        operation_id: str,
        *,
        result: dict[str, Any] | None = None,
        error: str | None = None,
    ) -> None:
        with self._lock:
            op = self._operations.get(operation_id)
            if op is None:
                return
            if result is not None:
                op.result = deepcopy(result)
                op.error = None
            else:
                op.result = None
                op.error = str(error or "Worktree creation failed")

    def get(self, operation_id: str, thread_id: str) -> _ManagedWorktreeOperation | None:
        with self._lock:
            op = self._operations.get(operation_id)
            if op is None or op.thread_id != thread_id:
                return None
            return _ManagedWorktreeOperation(
                operation_id=op.operation_id,
                thread_id=op.thread_id,
                started_monotonic=op.started_monotonic,
                result=deepcopy(op.result) if op.result is not None else None,
                error=op.error,
                task=op.task,
            )

    def clear(self) -> None:
        with self._lock:
            self._operations.clear()


_WORKTREE_OPERATIONS = _ManagedWorktreeOperationRegistry()


def _managed_thread_key(context: Any) -> str:
    if context is None:
        return ""
    return str(getattr(context, "conversation_id", "") or getattr(context, "session_id", "") or "").strip()


def _arguments_exceed_budget(args: Any) -> bool:
    try:
        encoded = json.dumps(args or {}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    except Exception:
        return True
    return len(encoded) > _MANAGED_WORKTREE_MAX_ARGUMENTS_BYTES


def _render_managed_json_result(tool: BaseTool, payload: dict[str, Any], *, is_error: bool = False) -> ToolResult:
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    if len(text.encode("utf-8")) > _MANAGED_WORKTREE_MAX_OUTPUT_BYTES:
        return tool._error_result(
            "Worktree result exceeds the display limit. Use the worktree browser to inspect retained checkouts; do not repeat creation."
        )
    return tool._error_result(text) if is_error else tool._success_result(text)


def _is_ephemeral_thread_context(context: Any) -> bool:
    if context is None:
        return False
    meta = getattr(context, "metadata", None)
    if isinstance(meta, dict) and meta.get("ephemeral") is True:
        return True
    repository = _worktree_repository(context)
    conv_id = str(getattr(context, "conversation_id", "") or "").strip()
    if repository is not None and conv_id:
        getter = getattr(repository, "get_conversation_summary", None) or getattr(repository, "get_conversation", None)
        if callable(getter):
            try:
                summary = getter(conv_id)
                if summary is not None and bool(getattr(summary, "ephemeral", False)):
                    return True
            except Exception:
                pass
    return False


def _is_explicitly_untrusted_context(context: Any) -> bool:
    if context is None:
        return False
    meta = getattr(context, "metadata", None)
    if isinstance(meta, dict):
        if meta.get("project_trusted") is False or meta.get("workspace_trusted") is False:
            return True
    model_exec = getattr(context, "model_execution", None)
    if model_exec is not None:
        cfg = getattr(model_exec, "config", None)
        stack = getattr(cfg, "config_layer_stack", None) if cfg is not None else None
        if stack is not None and getattr(stack, "project_trusted", True) is False:
            return True
    return False


def _is_source_project_trusted(source_cwd: Path, context: Any) -> bool:
    if _is_explicitly_untrusted_context(context):
        return False
    meta = getattr(context, "metadata", None) if context is not None else None
    raw_ctx_ws = getattr(context, "workspace_root", None) if context is not None else None
    same_workspace = False
    if raw_ctx_ws is not None:
        try:
            same_workspace = Path(raw_ctx_ws).expanduser().resolve() == source_cwd.expanduser().resolve()
        except OSError:
            same_workspace = False
    if same_workspace and isinstance(meta, dict) and meta.get("project_trusted") is True:
        return True
    from backend.workspace.trust import is_workspace_trusted

    return bool(is_workspace_trusted(source_cwd))


async def _list_thread_worktree_attachments(
    context: Any,
    *,
    cursor: Any = None,
) -> tuple[dict[str, Any] | None, str | None]:
    from backend.conversations.thread_resources import merged_thread_attachments

    repository = _worktree_repository(context)
    conv_id = str(getattr(context, "conversation_id", "") or "").strip() if context is not None else ""
    if repository is None or not conv_id:
        return None, "Managed attachments unavailable: thread repository is not bound"
    record = await to_thread_cancel_safe(repository.get_conversation, conv_id)
    if record is None:
        return None, "Managed attachments unavailable: conversation not found"
    start = 0
    if cursor is not None:
        if not isinstance(cursor, str) or not cursor.strip():
            return None, "Invalid pagination cursor"
        raw_cursor = cursor.strip()
        if not raw_cursor.isdigit():
            return None, "Invalid pagination cursor"
        start = int(raw_cursor)
    all_attachments = merged_thread_attachments(record, thread_id=conv_id)
    worktree_items = [
        item
        for item in all_attachments
        if isinstance(item, dict) and item.get("attachmentType") in {"worktree", "archived_worktree"}
    ]
    limit = 1
    page_items = worktree_items[start : start + limit]
    next_cursor = str(start + limit) if (start + limit) < len(worktree_items) else None
    data: list[dict[str, Any]] = []
    for item in page_items:
        att_type = str(item.get("attachmentType") or "worktree")
        raw_payload = item.get("payload")
        if att_type == "archived_worktree" and isinstance(raw_payload, dict) and isinstance(raw_payload.get("worktree"), dict):
            worktree_obj = raw_payload["worktree"]
        elif isinstance(raw_payload, dict):
            worktree_obj = raw_payload
        else:
            worktree_obj = {}
        entry: dict[str, Any] = {
            "id": item.get("id"),
            "type": att_type,
            "root": worktree_obj.get("root"),
            "workspaceRoot": worktree_obj.get("workspaceRoot"),
            "sourceCwd": worktree_obj.get("sourceCwd"),
        }
        if len(json.dumps(entry, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > _MANAGED_WORKTREE_MAX_LIST_ENTRY_BYTES:
            entry = {
                "id": item.get("id"),
                "type": att_type,
                "truncated": True,
                "message": "Inspect this attachment in the worktree browser for its full paths.",
            }
        data.append(entry)
    return {"data": data, "nextCursor": next_cursor}, None


async def _approve_worktree_creation(context: ToolExecutionContext | None, args: dict[str, Any], *, prepared=False, captured_repository=None) -> str | None:
    """Use the existing owned form elicitation for a model's Git request."""
    from backend.services.worktree_settings_service import (
        WorktreePreferenceSubscription, resolve_execution_worktree_repository, _same_worktree_repository,
    )

    if (context is None or context.workspace_root is None
            or (context.turn_environment is not None and context.turn_environment.is_remote)):
        return None
    if context.cancel_event is not None and context.cancel_event.is_set():
        raise asyncio.CancelledError
    repository = await resolve_execution_worktree_repository(context, context.workspace_root)
    if prepared and ((repository is None) != (captured_repository is None)
            or (repository is not None and not _same_worktree_repository(repository, captured_repository))):
        return "The source Git repository changed after this worktree request was prepared. No worktree was created."
    if repository is None:
        # Hook-only workspaces keep the existing ordinary tool approval.
        return None
    from backend.agent.tool_batch_execution import _await_approval_within_turn_deadline
    from backend.async_cleanup import cancel_and_drain_receipt
    from backend.llm.base import ToolCallEvent

    loop = asyncio.get_running_loop()
    changed = loop.create_future()
    def settle(value):
        if not changed.done():
            changed.set_result(value)
    admitted = []
    def subscribe():
        subscription = WorktreePreferenceSubscription(repository,
            lambda value: loop.call_soon_threadsafe(settle, value))
        admitted.append(subscription)
        return subscription
    try:
        subscription = await to_thread_cancel_safe(subscribe)
    except asyncio.CancelledError:
        if admitted:
            await to_thread_cancel_safe(admitted[0].close)
        raise
    emitted = False
    handler_task = approval_task = None
    try:
        if subscription.initial_preference != "ask":
            # Saved never/dirty guide the model; explicit creation is allowed.
            return None
        if context.emit_event is None or context.approval_handler is None or not context.tool_call_id:
            return "Worktree creation needs the user's answer, but the worktree permission prompt is unavailable. Do not retry using shell Git."
        if context.deadline_monotonic is not None and context.deadline_monotonic <= time.monotonic():
            return "The worktree request expired before the user could answer. No worktree was created."
        emitted = True
        await context.emit_event("ask_user", {
            "tool_call_id": context.tool_call_id, "tool_name": "create_worktree", "mode": "form",
            "question": f"Allow MiniCode to create a worktree for {repository.root}?",
            "schema": {"type": "object", "properties": {"preference": {
                "type": "string", "title": "Worktree permission", "default": "once",
                "oneOf": [
                    {"const": "once", "title": "Allow once"},
                    {"const": "always", "title": "Always allow"},
                    {"const": "dirty", "title": "Allow when checkout is dirty"},
                    {"const": "never", "title": "Never create"},
                ],
            }}, "required": ["preference"], "additionalProperties": False},
            "workspace_root": str(context.workspace_root),
        })
        # Start the real owner even when cancellation/deadline arrives while
        # emitting the form, so its finally removes the published request.
        handler_task = asyncio.create_task(context.approval_handler(context.tool_call_id))
        async def response(_request_id):
            return await handler_task
        approval_task = asyncio.create_task(_await_approval_within_turn_deadline(response,
            ToolCallEvent(id=context.tool_call_id, name="create_worktree", arguments=args), context))
        await asyncio.wait({approval_task, changed}, return_when=asyncio.FIRST_COMPLETED)
        if context.cancel_event is not None and context.cancel_event.is_set():
            raise asyncio.CancelledError
        if changed.done():
            answer = changed.result()
        else:
            result = await approval_task
            content = result.get("content")
            answer = content.get("preference") if isinstance(content, dict) else None
            action = str(result.get("elicitation_action") or result.get("action") or "").strip().lower()
            if action not in {"accept", "approve"} or answer not in {"once", "always", "dirty", "never"}:
                answer = "dismiss"
            if answer == "dismiss":
                answer = await to_thread_cancel_safe(subscription.answer, answer)
            else:
                current = await resolve_execution_worktree_repository(context, context.workspace_root)
                if current is None or not _same_worktree_repository(current, repository):
                    return "The source Git repository changed while waiting for the worktree permission. No worktree was created."
                # A settings update that already settled this listener wins
                # over a late response, without manufacturing a repo override.
                answer = await to_thread_cancel_safe(subscription.answer, answer, current)
        if answer == "dismiss":
            return "The worktree request was cancelled. Do not create a worktree or retry this request."
        if answer == "never":
            return "The user asked you not to create worktrees unless they ask for one in this chat. This request was declined. Do not retry unless the user asks again."
        current = await resolve_execution_worktree_repository(context, context.workspace_root)
        if current is None or not _same_worktree_repository(current, repository):
            return "The source Git repository changed while waiting for the worktree permission. No worktree was created."
        return None
    finally:
        await to_thread_cancel_safe(subscription.close)
        if emitted and handler_task is None:
            handler_task = asyncio.create_task(context.approval_handler(context.tool_call_id))
        if handler_task is not None:
            await asyncio.sleep(0)
            await cancel_and_drain_receipt([task for task in (approval_task, handler_task) if task is not None],
                timeout=5, label="worktree preference prompt", owner=context.pending_cleanup_tasks)
        changed.cancel()


def _worktree_repository(context: Any) -> Any | None:
    return context.run_context.conversation_repository if context and context.run_context else None


def _is_registered_hook_worktree(path: str, context: Any) -> bool:
    from backend.atomic_io import canonical_file_path_key

    repository = _worktree_repository(context)
    if repository is None or not context.conversation_id:
        return path in _HOOK_CREATED_WORKTREES
    record = repository.get_conversation(context.conversation_id)
    return record is not None and any(
        entry["backend"] == "hook" and canonical_file_path_key(entry["path"]) == canonical_file_path_key(path)
        for entry in record.worktree_registrations
    )


def _owned_git_worktree_path(manager: Any, requested_path: Path) -> Path:
    from backend.workspace.worktree import isolated_worktree_root
    from backend.services.worktree_settings_service import is_managed_worktree_path

    owned_root = isolated_worktree_root(Path(manager.repo_root))
    if requested_path.is_absolute():
        candidate = requested_path.expanduser().resolve()
    elif tuple(requested_path.parts[:2]) == (".minicode", "worktrees"):
        candidate = (Path(manager.repo_root) / requested_path).resolve()
    else:
        candidate = (owned_root / requested_path).resolve()
    if is_managed_worktree_path(candidate, Path(manager.repo_root)):
        return candidate
    try:
        relative = candidate.relative_to(owned_root)
    except ValueError as exc:
        raise ValueError(
            f"Worktree path must stay under MiniCode's owned root: {owned_root}"
        ) from exc
    if not relative.parts:
        raise ValueError("Worktree path must identify a child of the owned root")
    return candidate


async def _run_worktree_hook(
    hook_manager: Any | None,
    event: str,
    *,
    path: str,
    branch: str = "",
    base: str = "",
    reason: str = "",
) -> Any | None:
    from backend.hooks.manager import HookEvent

    hook_event = (
        HookEvent.WORKTREE_CREATE
        if event == "create"
        else HookEvent.WORKTREE_REMOVE
    )
    if hook_manager is None or not hook_manager.has_hooks(hook_event):
        return None
    if event == "create":
        return await hook_manager.run_worktree_create(
            path=path,
            branch=branch,
            base=base,
        )
    return await hook_manager.run_worktree_remove(path=path, reason=reason)


def _hook_result_error(result: Any, *, event: str) -> str:
    """Render a stable user-facing error from a HookResult-like value."""

    if result is None:
        return f"Worktree{event} hook did not return a result"
    return str(
        getattr(result, "message", "")
        or getattr(result, "feedback", "")
        or "\n".join(str(item) for item in (getattr(result, "errors", ()) or ()) if item)
        or f"Worktree{event} hook failed"
    ).strip()


def _normalize_hook_worktree_path(raw_path: Any, *, requested_path: Path, context: Any) -> Path | None:
    value = str(raw_path or "").strip()
    if not value:
        return None
    candidate = Path(value).expanduser()
    if not candidate.is_absolute():
        root = getattr(context, "workspace_root", None) if context is not None else None
        candidate = Path(root or requested_path.parent) / candidate
    return candidate.resolve()


class ListWorktreesTool(BaseTool):
    """列出所有 Git worktree"""

    name = "list_worktrees"
    result_kind = "workspace"
    activity_kind = "workspaceSearch"
    display_label = "List worktrees"
    read_only = True
    description = (
        "列出当前 Git 仓库的所有 worktree。"
        "Worktree 允许在同一个仓库中同时检出多个分支。"
    )
    permission = PermissionLevel.AUTO

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "cursor": {
                        "type": "string",
                        "description": "可选分页游标，用于按线程附件账本分页列出 worktree / archived_worktree 记录",
                    },
                },
                "required": [],
            },
            strict=True,
        )

    async def execute(
        self, args: dict[str, Any], context: ToolExecutionContext | None = None
    ) -> ToolResult:
        if _arguments_exceed_budget(args):
            return _render_managed_json_result(self, {"error": "Worktree arguments are too large"}, is_error=True)
        is_remote = bool(
            context is not None
            and context.turn_environment is not None
            and context.turn_environment.is_remote
        )
        repository = _worktree_repository(context)
        has_thread_ledger = bool(repository is not None and context is not None and context.conversation_id)
        if "cursor" in args or (not is_remote and has_thread_ledger):
            page, err = await _list_thread_worktree_attachments(context, cursor=args.get("cursor"))
            if err is not None:
                return _render_managed_json_result(self, {"error": err}, is_error=True)
            return _render_managed_json_result(self, page or {"data": [], "nextCursor": None})
        if is_remote:
            from backend.workspace.executor_worktree import executor_worktree_tool
            return await executor_worktree_tool(self, args, context)
        manager = await _resolve_worktree_manager(context)

        if manager is None:
            return self._error_result("当前目录不是 Git 仓库")

        worktrees = await to_thread_cancel_safe(manager.list_worktrees)

        if not worktrees:
            return self._success_result("没有找到 worktree")

        lines = [f"找到 {len(worktrees)} 个 worktree:\n"]

        for i, wt in enumerate(worktrees, 1):
            status = []
            if wt.is_bare:
                status.append("bare")
            if wt.is_detached:
                status.append("detached")

            status_str = f" [{', '.join(status)}]" if status else ""
            branch_info = wt.branch if wt.branch else f"detached at {wt.commit[:8]}"

            lines.append(f"{i}. {wt.path}")
            lines.append(f"   Branch: {branch_info}{status_str}")
            lines.append(f"   Commit: {wt.commit[:8]}")

        result = "\n".join(lines)
        return self._success_result(result)


class CreateWorktreeTool(BaseTool):
    """创建新的 Git worktree"""

    name = "create_worktree"
    result_kind = "workspace"
    activity_kind = "genericTool"
    display_label = "Create worktree"
    mutates_workspace = True
    description = (
        "创建新的 Git worktree。"
        "Worktree 允许在独立的目录中检出不同的分支，"
        "适用于并行开发、测试、代码审查等场景。"
    )
    permission = PermissionLevel.CONFIRM
    # The checker only fences declared path arguments, so leaving this off
    # let a worktree be created or restored anywhere on the host.
    workspace_path_fields = ("path",)
    _preference_prepared = False
    _preference_repository = None

    async def prepare_for_execution(self, context, args):
        from backend.services.worktree_settings_service import resolve_execution_worktree_repository

        if self._preference_prepared:
            return self
        prepared = copy(self)
        prepared._preference_prepared = True
        if (context.workspace_root is not None
                and (context.turn_environment is None or not context.turn_environment.is_remote)):
            prepared._preference_repository = await resolve_execution_worktree_repository(context, context.workspace_root)
        return prepared

    def check_permission(self, args=None, context=None):
        # The repository preference owns its interactive choice. Explicit
        # policy restrictions, sandbox and path checks still run centrally.
        # Git discovery is captured by async preflight, never in this sync
        # permission hook on the main event loop.
        if self._preference_prepared and self._preference_repository is not None:
            return PermissionLevel.AUTO
        return None

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "ref": {
                        "type": "string",
                        "description": "可选基线提交/分支引用（最多 128 字节；省略时自动解析仓库默认基线分支）",
                    },
                    "allowAsync": {
                        "type": "boolean",
                        "description": "Codex 托管模式异步创建标志（true 时后台创建并立即返回 operationId）",
                    },
                    "sourceRoot": {
                        "type": "string",
                        "description": "可选源仓库根目录（受信任项目）",
                    },
                    "path": {
                        "type": "string",
                        "description": "可选显式 Worktree 路径（向后兼容旧版同步路径模式）",
                    },
                    "branch": {
                        "type": "string",
                        "description": "分支名（旧版同步模式可选）",
                    },
                    "new_branch": {
                        "type": "boolean",
                        "description": "是否创建新分支（旧版同步模式默认 false）",
                        "default": False,
                    },
                    "commit": {
                        "type": "string",
                        "description": "基于的提交（旧版同步模式可选，默认为 HEAD）",
                    },
                },
                "required": [],
            },
            strict=True,
        )

    async def _execute_managed_async(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None,
    ) -> ToolResult:
        if _arguments_exceed_budget(args):
            return _render_managed_json_result(self, {"error": "Worktree arguments are too large"}, is_error=True)
        allow_async = args.get("allowAsync") if "allowAsync" in args else args.get("async")
        revision = args.get("ref")
        if revision is not None and not isinstance(revision, str):
            return _render_managed_json_result(
                self,
                {"error": "Use allowAsync: true and a revision of at most 128 bytes"},
                is_error=True,
            )
        if allow_async is not True or (
            isinstance(revision, str) and len(revision.encode("utf-8")) > _MANAGED_WORKTREE_MAX_REVISION_BYTES
        ):
            return _render_managed_json_result(
                self,
                {"error": "Use allowAsync: true and a revision of at most 128 bytes"},
                is_error=True,
            )
        if context is not None and context.turn_environment is not None and context.turn_environment.is_remote:
            return _render_managed_json_result(
                self,
                {"error": "Managed worktree tools require a local execution environment"},
                is_error=True,
            )
        raw_source_root = args.get("sourceRoot")
        if raw_source_root is not None:
            if not isinstance(raw_source_root, str) or not raw_source_root.strip():
                return _render_managed_json_result(
                    self,
                    {"error": "sourceRoot must be a non-empty path"},
                    is_error=True,
                )
            source_cwd = Path(raw_source_root).expanduser().resolve()
        elif context is not None and context.workspace_root is not None:
            source_cwd = Path(context.workspace_root).expanduser().resolve()
        else:
            return _render_managed_json_result(
                self,
                {"error": "Server cannot verify the task's execution environment"},
                is_error=True,
            )
        if not source_cwd.is_dir():
            return _render_managed_json_result(
                self,
                {"error": f"Source repository directory does not exist: {source_cwd}"},
                is_error=True,
            )
        if not _is_source_project_trusted(source_cwd, context):
            return _render_managed_json_result(
                self,
                {"error": "Source project is explicitly untrusted"},
                is_error=True,
            )
        refusal = await _approve_worktree_creation(
            context,
            args,
            prepared=self._preference_prepared,
            captured_repository=self._preference_repository,
        )
        if refusal is not None:
            return _render_managed_json_result(self, {"error": refusal}, is_error=True)

        repository = _worktree_repository(context)
        conv_id = str(getattr(context, "conversation_id", "") or "").strip() if context is not None else ""
        if repository is not None and conv_id:
            record = await to_thread_cancel_safe(repository.get_conversation, conv_id)
            if record is None:
                return _render_managed_json_result(
                    self,
                    {"error": "Managed attachments unavailable: conversation not found"},
                    is_error=True,
                )

        thread_key = _managed_thread_key(context)
        existing_id, operation_id, cap_error = _WORKTREE_OPERATIONS.create_pending(thread_key)
        if existing_id is not None:
            return _render_managed_json_result(self, {"type": "pending", "operationId": existing_id})
        if cap_error is not None or operation_id is None:
            return _render_managed_json_result(
                self,
                {"error": cap_error or "Too many worktree operations; inspect existing checkouts first"},
                is_error=True,
            )

        effective_context = (
            dataclass_replace(context, workspace_root=source_cwd)
            if context is not None and (context.workspace_root is None or Path(context.workspace_root).resolve() != source_cwd)
            else context
        )
        clean_revision = revision.strip() if isinstance(revision, str) and revision.strip() else None

        async def _worker() -> None:
            try:
                from backend.services.worktree_settings_service import (
                    allocate_codex_worktree_path,
                    bind_worktree_thread,
                )
                from backend.workspace.worktree import default_worktree_base

                manager = await _resolve_worktree_manager(effective_context)
                if manager is None:
                    _WORKTREE_OPERATIONS.settle(operation_id, error="当前目录不是 Git 仓库")
                    return

                def _allocate_and_create() -> tuple[Path, str]:
                    base_ref = clean_revision or default_worktree_base(manager.repo_root)
                    target = allocate_codex_worktree_path(manager.repo_root)
                    ok = manager.create_worktree(
                        path=target,
                        commit=base_ref,
                        detach=True,
                        owner_thread_id=None,
                    )
                    if not ok:
                        raise RuntimeError(f"Failed to create managed worktree at {target}")
                    return target, base_ref

                checkout_path, _base_ref = await to_thread_cancel_safe(_allocate_and_create)
                payload = {
                    "root": str(checkout_path),
                    "workspaceRoot": str(checkout_path),
                    "sourceCwd": str(source_cwd),
                }
                registration_error: str | None = None
                try:
                    if thread_key:
                        await to_thread_cancel_safe(bind_worktree_thread, checkout_path, thread_key)
                    if repository is not None and conv_id:
                        registered = await to_thread_cancel_safe(
                            repository.register_worktree,
                            conv_id,
                            path=str(checkout_path),
                            backend="git",
                            workspace_root=str(manager.repo_root),
                            source_cwd=str(source_cwd),
                            attachment_workspace_root=str(checkout_path),
                        )
                        if registered is None:
                            raise RuntimeError("Conversation not found while registering worktree attachment")
                except Exception as reg_exc:
                    registration_error = str(reg_exc) or type(reg_exc).__name__

                if registration_error is None:
                    _WORKTREE_OPERATIONS.settle(
                        operation_id,
                        result={
                            "type": "created",
                            "worktree": payload,
                            "message": (
                                "Keep the task cwd. Use the returned workspaceRoot explicitly "
                                "and request filesystem permissions if needed."
                            ),
                        },
                    )
                else:
                    _WORKTREE_OPERATIONS.settle(
                        operation_id,
                        result={
                            "type": "registrationFailed",
                            "worktree": payload,
                            "message": (
                                "Checkout retained; registration failed. Do not create a duplicate. "
                                "Inspect the worktree browser to recover."
                            ),
                        },
                    )
            except asyncio.CancelledError:
                _WORKTREE_OPERATIONS.settle(
                    operation_id,
                    error=(
                        "Worktree creation was interrupted. "
                        "Inspect managed worktrees before retrying."
                    ),
                )
            except Exception as exc:
                _WORKTREE_OPERATIONS.settle(operation_id, error=str(exc) or type(exc).__name__)

        task = asyncio.create_task(_worker(), name=f"managed-worktree-{operation_id[:8]}")
        _WORKTREE_OPERATIONS.attach_task(operation_id, task)
        return _render_managed_json_result(
            self,
            {
                "type": "pending",
                "operationId": operation_id,
                "message": (
                    "Creation is running. Poll status; do not repeat creation. "
                    "Work on independent tasks while waiting."
                ),
            },
        )

    async def execute(
        self, args: dict[str, Any], context: ToolExecutionContext | None = None
    ) -> ToolResult:
        from backend.agent.side_conversation import is_side_chat_context

        if is_side_chat_context(context) or _is_ephemeral_thread_context(context):
            return self._error_result(
                "Side conversations cannot retain worktree attachments. Request a new worktree in the main conversation."
            )
        if _is_explicitly_untrusted_context(context):
            return self._error_result("Source project is explicitly untrusted")

        path_str = str(args.get("path") or "").strip()
        is_managed_mode = (not path_str) or any(
            key in args for key in ("allowAsync", "async", "ref", "sourceRoot")
        )
        if is_managed_mode:
            return await self._execute_managed_async(args, context)

        branch = args.get("branch")
        new_branch = args.get("new_branch", False)
        commit = args.get("commit")

        refusal = await _approve_worktree_creation(context, args, prepared=self._preference_prepared,
            captured_repository=self._preference_repository)
        if refusal is not None:
            return self._error_result(refusal)

        requested_path = Path(path_str)
        hook_manager = (
            context.run_context.hook_manager
            if context is not None and context.run_context is not None
            else None
        )

        # Claude delegates WorktreeCreate to the configured hook as the VCS
        # backend.  Check this before resolving a Git manager: hook-only
        # projects are valid even when the current directory is not a Git
        # repository.
        hook_result = await _run_worktree_hook(
            hook_manager,
            "create",
            path=str(requested_path),
            branch=str(branch or ""),
            base=str(commit or "HEAD"),
        )
        if hook_result is not None:
            if getattr(hook_result, "blocked", False) or getattr(hook_result, "failed", False):
                return self._error_result(
                    f"WorktreeCreate hook blocked creation: {_hook_result_error(hook_result, event='Create')}"
                )
            hook_path = _normalize_hook_worktree_path(
                getattr(hook_result, "worktree_path", ""),
                requested_path=requested_path,
                context=context,
            )
            if hook_path is None:
                return self._error_result(
                    "WorktreeCreate hook completed without returning a worktree path"
                )
            _HOOK_CREATED_WORKTREES.add(str(hook_path))
            repository = _worktree_repository(context)
            if repository is not None and context.conversation_id:
                await to_thread_cancel_safe(
                    repository.register_worktree,
                    context.conversation_id,
                    path=str(hook_path),
                    backend="hook",
                    workspace_root=str(context.workspace_root or ""),
                )
            if context is not None and context.workspace_root:
                from backend.workspace.local_environment_lifecycle import run_context_worktree_environment
                await run_context_worktree_environment(Path(context.workspace_root), hook_path, "setup", context)
            return self._success_result(
                f"已通过 WorktreeCreate hook 创建 worktree: {hook_path}"
            )

        if context is not None and context.turn_environment is not None and context.turn_environment.is_remote:
            from backend.workspace.executor_worktree import executor_worktree_tool
            return await executor_worktree_tool(self, args, context)
        manager = await _resolve_worktree_manager(context)

        if manager is None:
            return self._error_result("当前目录不是 Git 仓库")

        try:
            path = _owned_git_worktree_path(manager, requested_path)
        except ValueError as exc:
            return self._error_result(str(exc))

        success = await to_thread_cancel_safe(
            manager.create_worktree,
            path=path,
            branch=branch,
            new_branch=new_branch,
            commit=commit,
        )

        if success:
            repository = _worktree_repository(context)
            if repository is not None and context.conversation_id:
                await to_thread_cancel_safe(
                    repository.register_worktree,
                    context.conversation_id,
                    path=str(path),
                    backend="git",
                    workspace_root=str(manager.repo_root),
                    source_cwd=str(context.workspace_root or manager.repo_root),
                )
            branch_info = f"分支 {branch}" if branch else f"提交 {commit or 'HEAD'}"
            return self._success_result(
                f"已创建 worktree: {path}\n基于: {branch_info}"
            )
        else:
            return self._error_result(f"创建 worktree 失败: {path}")


class GetWorktreeCreationStatusTool(BaseTool):
    """非阻塞轮询托管 worktree 异步创建状态（Codex `get_worktree_creation_status` 1:1 契约）"""

    name = "get_worktree_creation_status"
    result_kind = "workspace"
    activity_kind = "workspaceSearch"
    display_label = "Get worktree creation status"
    read_only = True
    description = (
        "查询异步 create_worktree 操作的当前状态（pending / created / registrationFailed / failed）。"
    )
    permission = PermissionLevel.AUTO

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "operationId": {
                        "type": "string",
                        "description": "create_worktree 返回的异步操作 ID",
                    },
                },
                "required": ["operationId"],
            },
            strict=True,
        )

    async def execute(
        self, args: dict[str, Any], context: ToolExecutionContext | None = None
    ) -> ToolResult:
        if _arguments_exceed_budget(args):
            return _render_managed_json_result(self, {"error": "Worktree arguments are too large"}, is_error=True)
        operation_id = args.get("operationId")
        if not isinstance(operation_id, str) or not operation_id.strip():
            return _render_managed_json_result(self, {"error": "operationId must be a non-empty string"}, is_error=True)
        operation_id = operation_id.strip()
        thread_key = _managed_thread_key(context)
        operation = _WORKTREE_OPERATIONS.get(operation_id, thread_key)
        if operation is None:
            return _render_managed_json_result(
                self,
                {
                    "error": (
                        "Unknown operation. Inspect this task's worktree attachments "
                        "before creating another checkout."
                    )
                },
                is_error=True,
            )
        if operation.is_pending:
            return _render_managed_json_result(
                self,
                {"type": "pending", "operationId": operation_id},
            )
        if operation.result is not None:
            return _render_managed_json_result(self, operation.result)
        return _render_managed_json_result(
            self,
            {"error": operation.error or "Worktree creation failed"},
            is_error=True,
        )


class RemoveWorktreeTool(BaseTool):
    """删除 Git worktree"""

    name = "remove_worktree"
    result_kind = "workspace"
    activity_kind = "genericTool"
    display_label = "Remove worktree"
    mutates_workspace = True
    destructive = True
    description = (
        "删除指定的 Git worktree。"
        "注意: 如果 worktree 中有未提交的更改，需要使用 force=true 强制删除。"
    )
    permission = PermissionLevel.CONFIRM
    # The checker only fences declared path arguments, so leaving this off
    # let a worktree be created or restored anywhere on the host.
    workspace_path_fields = ("path",)

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Worktree 路径",
                    },
                    "force": {
                        "type": "boolean",
                        "description": "是否强制删除（即使有未提交的更改，默认 false）",
                        "default": False,
                    },
                },
                "required": ["path"],
            },
            strict=True,
        )

    async def execute(
        self, args: dict[str, Any], context: ToolExecutionContext | None = None
    ) -> ToolResult:
        from backend.agent.side_conversation import is_side_chat_context

        if is_side_chat_context(context):
            return self._error_result(
                "Removing a worktree is not allowed in a side conversation. Direct worktree requests to the main thread."
            )
        path_str = args.get("path", "")
        force = args.get("force", False)

        if not path_str:
            return self._error_result("缺少 path 参数")

        requested_path = Path(path_str)
        normalized_path = str(_normalize_hook_worktree_path(path_str, requested_path=requested_path, context=context))
        hook_manager = (
            context.run_context.hook_manager
            if context is not None and context.run_context is not None
            else None
        )
        hook_mgr_result = None
        registered_hook = _is_registered_hook_worktree(normalized_path, context)
        if registered_hook:
            if context is not None and context.workspace_root:
                from backend.workspace.local_environment_lifecycle import run_context_worktree_environment
                await run_context_worktree_environment(Path(context.workspace_root), Path(normalized_path), "cleanup", context)
            hook_mgr_result = await _run_worktree_hook(
                hook_manager,
                "remove",
                path=normalized_path,
                reason="force" if force else "remove",
            )
        if hook_mgr_result is not None:
            if getattr(hook_mgr_result, "blocked", False) or getattr(hook_mgr_result, "failed", False):
                return self._error_result(
                    f"WorktreeRemove hook blocked removal: {_hook_result_error(hook_mgr_result, event='Remove')}"
                )
            _HOOK_CREATED_WORKTREES.discard(normalized_path)
            repository = _worktree_repository(context)
            if repository is not None and context.conversation_id:
                await to_thread_cancel_safe(repository.unregister_worktree, context.conversation_id, path=normalized_path)
            return self._success_result(
                f"已通过 WorktreeRemove hook 删除 worktree: {normalized_path}"
            )
        if registered_hook:
            return self._error_result("该 worktree 由 hook 创建；请配置 WorktreeRemove hook 后再删除。")

        from backend.workspace.executor_service import uses_executor_io
        if uses_executor_io(context):
            from backend.workspace.executor_worktree import executor_worktree_tool
            return await executor_worktree_tool(self, args, context)

        manager = await _resolve_worktree_manager(context)

        if manager is None:
            return self._error_result("当前目录不是 Git 仓库")

        try:
            path = _owned_git_worktree_path(manager, requested_path)
        except ValueError as exc:
            return self._error_result(str(exc))

        removal = await to_thread_cancel_safe(manager.safe_remove_worktree, path=path, force=force,
                                              conversation_id=context.conversation_id if context is not None else "")

        if removal.removed:
            repository = _worktree_repository(context)
            if repository is not None and context.conversation_id:
                await to_thread_cancel_safe(repository.unregister_worktree, context.conversation_id, path=str(path))
            saved = f"\n  快照 ID: {removal.snapshot.id}" if removal.snapshot else ""
            return self._success_result(f"已删除 worktree: {path}{saved}")
        else:
            return self._error_result(f"删除 worktree 失败: {path}\n{removal.error}")


async def _resolve_worktree_manager(context: "ToolExecutionContext | None"):
    """Bind model-facing Git execution to the current workspace and sandbox."""
    from backend.workspace.worktree import NotGitRepositoryError, WorktreeManager, get_global_worktree_manager

    if context is None:
        return await to_thread_cancel_safe(get_global_worktree_manager)
    root = context.workspace_root
    if root:
        from backend.sandbox.policy import (
            AdditionalPermissionProfile, FileSystemAccessMode, FileSystemPath,
            FileSystemPermissions, FileSystemSandboxEntry, sandbox_policy_for_permission_context,
        )
        from backend.tools.git_support import _run_git, SandboxRunner

        workspace = Path(root).resolve()
        captured_policy = context.sandbox_policy or sandbox_policy_for_permission_context(workspace, context.permission)
        resolved_policy = captured_policy.resolve(cwd=workspace)
        loop = asyncio.get_running_loop()

        def worktree_access(path, write):
            access = resolved_policy.resolve_access(path)
            if not access.can_read or (write and not access.can_write):
                raise PermissionError("Complete worktree access is required for snapshot or removal")

        def git_runner(argv, *, cwd, env, check, index_file=None, text=False, encoding="utf-8", **options):
            policy = captured_policy
            worktree_write_paths = ()
            sub_idx = 1
            while sub_idx < len(argv):
                tok = argv[sub_idx]
                if tok == "--no-optional-locks":
                    sub_idx += 1
                elif tok == "-c" and sub_idx + 1 < len(argv):
                    sub_idx += 2
                else:
                    break
            git_args = argv[sub_idx:]
            if git_args[:2] in (["worktree", "add"], ["worktree", "remove"]):
                pos_idx = 2
                while pos_idx < len(git_args):
                    arg = git_args[pos_idx]
                    if arg in {"-b", "-B"}:
                        pos_idx += 2
                    elif arg in {"--detach", "-d", "--force", "-f", "--no-checkout", "--checkout", "--guess-remote", "--no-guess-remote", "--track", "--no-track", "--lock", "--orphan"}:
                        pos_idx += 1
                    elif arg in {"--", "--end-of-options"}:
                        pos_idx += 1
                        break
                    else:
                        break
                target = Path(git_args[pos_idx]).resolve()
                worktree_write_paths = (target.parent,)
                # A fixed Git operation addresses the tool's owned path (or
                # a repository-validated restore record). Reopen only the
                # default metadata mask where this captured policy already
                # grants write access; explicit readonly/denied paths stay so.
                if policy.resolve(cwd=workspace).resolve_access(target) is FileSystemAccessMode.WRITE:
                    entries = []
                    if policy.protect_workspace_metadata:
                        # Materialize the metadata parent even before it
                        # exists. An ancestor scratch/TMP write root must not
                        # make siblings of this exact worktree writable.
                        entries.append(FileSystemSandboxEntry(
                            FileSystemPath.path(workspace / ".minicode"), FileSystemAccessMode.READ,
                        ))
                    entries.append(FileSystemSandboxEntry(FileSystemPath.path(target), FileSystemAccessMode.WRITE))
                    policy = policy.with_additional_permissions(AdditionalPermissionProfile(
                        file_system=FileSystemPermissions(tuple(entries)),
                    ))
            read_only = bool(git_args) and (git_args[0] in {"rev-parse", "status"} or git_args[:2] in (["worktree", "list"], ["branch", "--show-current"]))
            launch_cwd = Path(cwd)
            if (read_only and launch_cwd.resolve() != workspace
                    and SandboxRunner(policy).capability(cwd=launch_cwd).backend == "windows-elevated-wfp"):
                # Prepare the captured repository owner before Git follows a
                # linked checkout's metadata pointer. Keep status scoped by -C.
                argv = [argv[0], "-C", str(launch_cwd), *argv[1:]]
                launch_cwd = workspace
            safe_env: dict[str, str] = {}
            if isinstance(env, dict):
                _SAFE_WORKTREE_ENV_KEYS = {
                    "GIT_LFS_SKIP_SMUDGE",
                    "GIT_TERMINAL_PROMPT",
                    "GIT_CONFIG_PARAMETERS",
                    "GIT_AUTHOR_NAME",
                    "GIT_AUTHOR_EMAIL",
                    "GIT_AUTHOR_DATE",
                    "GIT_COMMITTER_NAME",
                    "GIT_COMMITTER_EMAIL",
                    "GIT_COMMITTER_DATE",
                    "LC_ALL",
                    "LC_MESSAGES",
                    "LANGUAGE",
                }
                for key, value in env.items():
                    if key in _SAFE_WORKTREE_ENV_KEYS and isinstance(value, str):
                        safe_env[key] = value
            operation = asyncio.run_coroutine_threadsafe(_run_git(
                argv, root=workspace, cwd=launch_cwd, context=context,
                sandbox_policy=policy, write_git_metadata=not read_only,
                worktree_write_paths=worktree_write_paths,
                timeout=options["timeout"],
                index_file=index_file,
                extra_env=safe_env or None,
            ), loop)
            try:
                result = operation.result()
            except concurrent.futures.CancelledError:
                raise asyncio.CancelledError
            if text:
                result = subprocess.CompletedProcess(result.args, result.returncode,
                    result.stdout.decode(encoding), result.stderr.decode(encoding))
            if check and result.returncode:
                raise subprocess.CalledProcessError(result.returncode, argv, output=result.stdout, stderr=result.stderr)
            return result

        try:
            from backend.workspace.local_environment_lifecycle import context_environment_runner
            return await to_thread_cancel_safe(WorktreeManager, workspace, git_runner=git_runner,
                environment_runner=context_environment_runner(context, loop),
                git_path_mapper=SandboxRunner(captured_policy).map_path_to_sandbox,
                git_path_unmapper=SandboxRunner(captured_policy).map_path_from_sandbox,
                worktree_access=worktree_access)
        except NotGitRepositoryError:
            return None
    return None


class SnapshotWorktreeTool(BaseTool):
    """为 worktree 抓取可恢复快照"""

    name = "worktree_snapshot"
    result_kind = "workspace"
    activity_kind = "genericTool"
    display_label = "Snapshot worktree"
    mutates_workspace = True
    description = (
        "为一个 worktree 抓取可恢复的快照(包含未提交的 tracked 与 untracked 改动)。"
        "适合在清理/删除一个隔离 worktree 之前手动保存,之后可用 worktree_restore 恢复。"
        "省略 path 时默认对当前工作区。"
    )
    permission = PermissionLevel.CONFIRM
    # The checker only fences declared path arguments, so leaving this off
    # let a worktree be created or restored anywhere on the host.
    workspace_path_fields = ("path",)

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "要快照的 worktree 路径(可选,默认当前工作区)",
                    },
                    "label": {
                        "type": "string",
                        "description": "可选的备注标签",
                    },
                },
                "required": [],
            },
        )

    async def execute(
        self, args: dict[str, Any], context: ToolExecutionContext | None = None
    ) -> ToolResult:
        from backend.workspace.executor_service import uses_executor_io
        if uses_executor_io(context):
            from backend.workspace.executor_worktree import executor_worktree_tool
            return await executor_worktree_tool(self, args, context)
        manager = await _resolve_worktree_manager(context)
        if manager is None:
            return self._error_result("当前目录不是 Git 仓库")

        path_str = args.get("path") or (getattr(context, "workspace_root", None) if context else None)
        if not path_str:
            return self._error_result("缺少 path 参数,且无法从上下文推断工作区")

        snapshot_path = Path(path_str).expanduser()
        if not snapshot_path.is_absolute():
            snapshot_path = Path(context.workspace_root if context is not None else manager.repo_root) / snapshot_path
        record = await to_thread_cancel_safe(
            manager.snapshot_worktree,
            snapshot_path.resolve(),
            conversation_id=context.conversation_id if context is not None else "",
            label=str(args.get("label", "")),
        )
        if record is None:
            return self._error_result(f"快照失败: {path_str}")
        repository = _worktree_repository(context)
        if repository is not None and context.conversation_id:
            await to_thread_cancel_safe(
                repository.thread_resources.add,
                context.conversation_id,
                "worktree_snapshot",
                record.id,
                record.to_dict(),
            )
        return self._success_result(
            f"已保存 worktree 快照\n"
            f"  快照 ID: {record.id}\n"
            f"  提交: {record.snapshot_sha[:8]}\n"
            f"  引用: {record.snapshot_ref}\n"
            f"  原路径: {record.original_path}\n"
            f"用 worktree_restore(snapshot_id=\"{record.id}\") 可恢复。"
        )


class RestoreWorktreeTool(BaseTool):
    """从快照恢复 worktree"""

    name = "worktree_restore"
    result_kind = "workspace"
    activity_kind = "genericTool"
    display_label = "Restore worktree"
    mutates_workspace = True
    description = (
        "把一个 worktree 快照恢复成新的 worktree(detached 在快照提交上),"
        "找回当时未提交的全部改动。用 list_worktree_snapshots 查看可用快照。"
    )
    permission = PermissionLevel.CONFIRM
    # The checker only fences declared path arguments, so leaving this off
    # let a worktree be created or restored anywhere on the host.
    workspace_path_fields = ("dest",)

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "snapshot_id": {
                        "type": "string",
                        "description": "要恢复的快照 ID(来自 list_worktree_snapshots)",
                    },
                    "dest": {
                        "type": "string",
                        "description": "恢复目标路径(可选,默认原路径;被占用时自动加 -restored 后缀)",
                    },
                },
                "required": ["snapshot_id"],
            },
        )

    async def execute(
        self, args: dict[str, Any], context: ToolExecutionContext | None = None
    ) -> ToolResult:
        snapshot_id = str(args.get("snapshot_id", "")).strip()
        if not snapshot_id:
            return self._error_result("缺少 snapshot_id 参数")

        from backend.workspace.executor_service import uses_executor_io
        if uses_executor_io(context):
            from backend.workspace.executor_worktree import executor_worktree_tool
            return await executor_worktree_tool(self, {**args, "snapshot_id": snapshot_id}, context)

        manager = await _resolve_worktree_manager(context)
        if manager is None:
            return self._error_result("当前目录不是 Git 仓库")

        dest = args.get("dest")
        if dest:
            dest = Path(dest).expanduser()
            if not dest.is_absolute():
                dest = Path(context.workspace_root if context is not None else manager.repo_root) / dest
        result = await to_thread_cancel_safe(
            manager.restore_snapshot,
            snapshot_id,
            dest=dest.resolve() if dest else None,
        )
        if not result.restored:
            return self._error_result(f"恢复失败: {result.error or snapshot_id}")
        repository = _worktree_repository(context)
        if repository is not None and context.conversation_id:
            await to_thread_cancel_safe(
                repository.register_worktree,
                context.conversation_id,
                path=str(result.path),
                backend="git",
                workspace_root=str(manager.repo_root),
            )
        return self._success_result(
            f"已从快照 {snapshot_id} 恢复 worktree\n"
            f"  路径: {result.path}\n"
            "该 worktree 处于 detached HEAD,改动以快照提交的形式存在。"
        )


class ListWorktreeSnapshotsTool(BaseTool):
    """列出 worktree 快照"""

    name = "list_worktree_snapshots"
    result_kind = "workspace"
    activity_kind = "workspaceSearch"
    display_label = "List worktree snapshots"
    read_only = True
    description = (
        "列出通过 worktree_snapshot 手动保存的 worktree 快照,最新在前。"
        "快照不会在删除 worktree 前自动创建——移除包含未提交更改的 worktree 前,"
        "必须先显式调用 worktree_snapshot。可选 conversation_id 过滤。"
    )
    permission = PermissionLevel.AUTO

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "conversation_id": {
                        "type": "string",
                        "description": "按会话过滤(可选)",
                    },
                },
                "required": [],
            },
        )

    async def execute(
        self, args: dict[str, Any], context: ToolExecutionContext | None = None
    ) -> ToolResult:
        from backend.workspace.executor_service import uses_executor_io
        if uses_executor_io(context):
            from backend.workspace.executor_worktree import executor_worktree_tool
            return await executor_worktree_tool(self, args, context)
        manager = await _resolve_worktree_manager(context)
        if manager is None:
            return self._error_result("当前目录不是 Git 仓库")

        conversation_id = str(args.get("conversation_id", "")).strip() or None
        records = await to_thread_cancel_safe(manager.list_snapshots, conversation_id)
        if not records:
            return self._success_result("没有找到 worktree 快照")

        lines = [f"找到 {len(records)} 个快照:\n"]
        for i, record in enumerate(records, 1):
            lines.append(f"{i}. {record.id}  ({record.snapshot_sha[:8]})")
            lines.append(f"   原路径: {record.original_path}")
            lines.append(f"   分支: {record.branch or '-'}  时间: {record.created_at}")
            if record.label:
                lines.append(f"   备注: {record.label}")
        return self._success_result("\n".join(lines))
