"""Local Desktop worktree attachment lifecycle (26.1218.51550, S88a and exH)."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from dataclasses import dataclass, field
import os
from pathlib import Path
import subprocess
import time
from typing import Any
from uuid import uuid4

from backend.app_server.protocol import JsonRpcError
from backend.async_cleanup import to_thread_cancel_safe
from backend.conversations.thread_resources import merged_thread_attachments, worktree_identity
from backend.services import worktree_settings_service as settings
from backend.services.codex_app_tools_service import AppToolError, _publish_sidebar_thread_metadata
from backend.workspace.worktree import WorktreeManager


_RETRY = (
    "Call attach_worktree with path set to worktreeWorkspaceRoot to retry attachment and the working-directory "
    "update. If that tool is unavailable, continue working at the returned workspace path; do not create another checkout."
)
_UNAVAILABLE = "Worktree status is unavailable for this chat and host. Check the attachment list before retrying."


@dataclass(frozen=True)
class _Checkout:
    root: Path
    workspace: Path
    managed: bool
    owner: str | None


def _inspect(path: str) -> _Checkout:
    # Desktop getWorktreeForAttachment checks the actual linked checkout, not
    # merely the presence of a .git file or membership in a managed directory.
    if path.startswith(("//", "\\\\")):
        raise ValueError("UNC and device paths cannot be attached.")
    if not Path(path).is_absolute():
        raise ValueError("path must be an absolute path.")
    workspace = Path(os.path.normpath(path))
    if not workspace.is_dir():
        raise ValueError("path must be a directory.")
    repository = settings.resolve_worktree_repository(workspace)
    if not repository:
        raise ValueError("Choose a registered linked Git worktree.")
    manager = WorktreeManager(workspace)
    root = manager.worktree_root(workspace)
    git_dir = manager._worktree_git_dir(root)
    if (not git_dir or git_dir.resolve() == Path(repository.common_dir)
            or not any(w.path.resolve() == root for w in manager.list_worktrees()[1:])):
        raise ValueError("Choose a registered linked Git worktree.")
    if not workspace.is_relative_to(root) or not workspace.resolve().is_relative_to(root):
        raise ValueError("Use a workspace path inside the managed checkout, not an external symlink.")
    managed = settings.is_managed_worktree_path(root, Path(repository.root))
    owner = settings.worktree_owner_thread_id(root)
    if not managed and not owner and any(os.path.lexists(git_dir / name)
            for name in ("codex-thread.json", "codex-managed-incarnation")):
        raise ValueError("This checkout has no verifiable Codex owner.")
    return _Checkout(root, workspace.resolve(), managed, owner)


def _owner(repo, thread_id: str) -> str:
    seen = set()
    while thread_id not in seen:
        seen.add(thread_id)
        record = repo.get_conversation_summary(thread_id) if thread_id else None
        if record is None:
            raise ValueError("The worktree's owning task could not be found.")
        if not record.parent_conversation_id:
            return thread_id
        thread_id = record.parent_conversation_id
    raise ValueError("The worktree's task ancestry contains a cycle.")


@dataclass
class _Operation:
    store: str
    caller: str
    owner: str
    request: str
    root: Path
    status: dict = field(default_factory=lambda: {
        "operationId": str(uuid4()), "revision": 0, "stage": "preparing", "progress": None, "result": None,
    })
    task: asyncio.Task | None = None
    completed_at: float | None = None

    def update(self, stage, result=None):
        self.status.update(revision=self.status["revision"] + 1, stage=stage, result=result)

    def response(self, guidance):
        result = self.status["result"]
        if result is None:
            return {"type": "pending", **self.status, "guidance": guidance}
        return _response(result)


_operations: dict[str, _Operation] = {}


def _prune():
    cutoff = time.monotonic() - 3600
    for key, op in list(_operations.items()):
        if op.completed_at is not None and op.completed_at <= cutoff:
            del _operations[key]


def _response(data):
    result = data.get("result", data)
    if result and result.get("registrationError") is not None:
        return {**deepcopy(data), "guidance": _RETRY}
    return deepcopy(data)


def creation_status(repo, caller, args):
    # S88a accepts these two legacy polling fields without advertising them
    # in tools/list. getCreationStatus returns a snapshot without waiting.
    key = args.get("operationId")
    if (not isinstance(key, str) or not key or args.keys() - {"operationId", "afterRevision", "waitMs"}
            or any(type(args.get(k, 0)) is not int or args.get(k, 0) < 0 for k in ("afterRevision", "waitMs"))
            or args.get("waitMs", 0) > 60_000):
        raise AppToolError("Invalid worktree creation status arguments.", code="ERR_INVALID_ARGS")
    _prune()
    op = _operations.get(key)
    if op is None or caller not in (op.caller, op.owner) or op.store != repo.store_instance_id():
        raise AppToolError(_UNAVAILABLE, code="ERR_NOT_FOUND")
    return _response(op.status)


def _related(repo, op):
    from backend.app_server.thread_rollout import session_source_kind

    related = {op.owner, op.caller}
    children = {}
    repo.directory.ensure_current()
    for item in repo.list_conversations(include_attached=True, use_state_db_only=True):
        if session_source_kind(item) == "subAgentThreadSpawn":
            children.setdefault(item.parent_conversation_id, set()).add(item.id)
    pending = [op.owner]
    while pending:
        for child in children.pop(pending.pop(), ()):
            related.add(child)
            pending.append(child)
    return related


def _verify_managed(repo, op, checkout):
    current = _inspect(str(checkout.workspace))
    if current != checkout:
        raise ValueError("Could not verify the linked worktree directory.")
    caller = repo.get_conversation(op.caller)
    if not caller:
        raise ValueError("The calling task could not be found.")
    shared = checkout.owner and _owner(repo, checkout.owner) != op.owner
    ids = {op.owner, op.caller} if shared else _related(repo, op)
    if checkout.owner:
        ids.add(checkout.owner)
    attached = set()
    for tid in ids:
        for item in merged_thread_attachments(repo.get_conversation(tid), tid):
            if item["identityKey"] != str(checkout.root):
                continue
            if item["attachmentType"] == "archived_worktree":
                raise ValueError("This worktree has been archived. Restore it before attaching it.")
            if item["attachmentType"] == "worktree":
                attached.add(tid)
    if not checkout.owner and not attached:
        raise ValueError("Cannot verify that this ownerless worktree belongs to this task.")
    return caller, shared, attached - {op.owner}


async def _add(repo, server, owner, checkout, **extra):
    root = str(checkout.root)
    payload = {"hostId": "local", "root": root, "workspaceRoot": str(checkout.workspace), **extra}
    if server is not None:
        await server.handle_thread_attachment_add({"threadId": owner, "attachmentType": "worktree",
            "identityKey": root, "payload": payload}, None)
    else:
        await to_thread_cancel_safe(repo.thread_resources.add, owner, "worktree", worktree_identity(root), payload)
    await _publish_sidebar_thread_metadata(repo)


async def _register(repo, server, op, checkout):
    from backend.app_server.service import _can_accept_direct_input
    from backend.app_server.thread_rollout import session_source_kind
    from backend.conversations.multi_agent_version import multi_agent_version_from_snapshot

    caller, shared, children = await to_thread_cancel_safe(_verify_managed, repo, op, checkout)
    root = str(checkout.root)
    workspace = str(checkout.workspace)
    result = {"type": "created", "worktreeGitRoot": root, "worktreeWorkspaceRoot": workspace, "registrationError": None}
    if shared:
        await _add(repo, server, op.owner, checkout, managed=False)
        return {**result, "guidance": "Use worktreeWorkspaceRoot explicitly. The original chat still owns this worktree."}
    op.update("registering")
    try:
        await _add(repo, server, op.owner, checkout, sourceCwd=caller.execution_cwd or caller.workspace_root)
        if not checkout.owner:
            await to_thread_cancel_safe(settings.bind_worktree_thread, checkout.root, op.owner)
        for child in children:
            if server is not None:
                await server.handle_thread_attachment_remove({"threadId": child, "attachmentType": "worktree",
                    "identityKey": root}, None)
            else:
                await to_thread_cancel_safe(repo.unregister_worktree, child, path=root)
        if not _can_accept_direct_input(multi_agent_version_from_snapshot(caller.context_snapshot),
                is_thread_spawn=session_source_kind(caller) == "subAgentThreadSpawn"):
            result["guidance"] = (
                "The worktree is attached to the parent chat. This thread cannot change its working directory "
                "through the app server. Use worktreeWorkspaceRoot explicitly for this and subsequent turns.")
        elif caller.projectless_output_dir and not caller.project_id:
            result["guidance"] = (
                "Use worktreeWorkspaceRoot explicitly for commands and edits in this checkout. Request filesystem access if needed.")
        elif server is not None:
            await server.handle_thread_settings_update({"threadId": op.caller, "cwd": workspace}, None)
        else:
            # Native WS conversations share storage with JSON-RPC but need not
            # have an open app-server connection. Preserve the project binding.
            def update_cwd(record):
                record.execution_cwd = workspace
            if not await to_thread_cancel_safe(repo._mutate_meta, op.caller, update_cwd):
                raise ValueError("Could not update the worktree working directory.")
    except Exception as exc:
        result["registrationError"] = str(exc) or "Worktree registration failed."
    return result


async def _run(repo, server, op, checkout):
    try:
        result = await _register(repo, server, op, checkout)
    except asyncio.CancelledError:
        _operations.pop(op.status["operationId"], None)
        raise
    except Exception as exc:
        result = {"type": "error", "message": str(exc) or "Worktree creation failed."}
    op.update("completed" if result["type"] == "created" else "failed", result)
    op.completed_at = time.monotonic()
    op.task = None


async def attach(repo, server, caller, args, meta):
    if set(args) != {"path"} or not isinstance(args["path"], str) or not args["path"]:
        raise AppToolError("attach_worktree requires path.", code="ERR_INVALID_ARGS")
    from backend.app_server.service import active_app_server_for_thread

    store = repo.store_instance_id()
    server = active_app_server_for_thread(store, caller) or server
    if server is not None and server.repository.store_instance_id() != store:
        raise AppToolError("The active thread belongs to a different store.", code="ERR_NOT_FOUND")
    try:
        owner = await to_thread_cancel_safe(_owner, repo, caller)
        checkout = await to_thread_cancel_safe(_inspect, args["path"])
        if not checkout.managed:
            if checkout.owner and await to_thread_cancel_safe(_owner, repo, checkout.owner) != owner:
                return {"type": "error", "message": "This linked worktree belongs to another chat."}
            await _add(repo, server, owner, checkout, managed=False)
            return {"type": "attached"}
    except (ValueError, OSError, subprocess.SubprocessError, JsonRpcError) as exc:
        raise AppToolError(str(exc), code="ERR_INVALID_ARGS") from exc

    request_id = meta.get("callId") or meta.get("openai/toolCallId") or str(uuid4())
    _prune()
    for op in _operations.values():
        if op.store == store and op.caller == caller and op.request == request_id:
            return op.response("Continue checking this operation; do not create another worktree.")
    if any(op.root == checkout.root and op.task for op in _operations.values()):
        return {"type": "error", "message": "Another worktree operation is in progress. Retry when it finishes."}
    op = _Operation(store, caller, owner, request_id, checkout.root)
    _operations[op.status["operationId"]] = op
    op.task = asyncio.create_task(_run(repo, server, op, checkout))
    await asyncio.wait([op.task], timeout=1)
    return op.response("Attachment is still pending. Check get_worktree_creation_status with the operationId before using the checkout.")
