from __future__ import annotations

from backend.async_cleanup import to_thread_cancel_safe

import asyncio
import logging
from typing import Any, TYPE_CHECKING

from backend.ws.command_scope import resolve_command_scope

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession

logger = logging.getLogger(__name__)


async def _activate_workspace_for_command(
    session: "WebSocketSession",
    data: dict[str, Any],
    *,
    command: str,
) -> bool:
    """Opening a project starts a new conversation; history keeps its owner."""
    from backend.ws.command_results import emit_command_error
    from backend.ws.handlers.conversation import handle_conversation_create

    project_path = str(data.get("path") or "").strip()
    if not project_path:
        await emit_command_error(session, command, "Project path is required")
        return True
    return await handle_conversation_create(
        session,
        {
            "workspace_root": project_path,
            "title": "New chat",
            "conversation_type": "main",
            "permission_mode": data.get("permission_mode"),
        },
        command=command,
    )


async def handle_workspace_import(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _activate_workspace_for_command(session, data, command="workspace.import")


async def handle_workspace_switch(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _activate_workspace_for_command(session, data, command="workspace.switch")


async def handle_workspace_recent(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.workspace_service import list_workspace_recent_payload

    payload = await asyncio.to_thread(list_workspace_recent_payload)
    await session.send_payload(payload, log_context="workspace.recent.list")
    return True


async def handle_workspace_recent_remove(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.workspace_service import remove_workspace_recent
    from backend.services.workspace_history import workspace_project_roots
    from backend.services.thread_metadata_service import publish_project_metadata
    from backend.workspace.recent_projects import RecentProjectPersistenceError
    from backend.ws.command_results import emit_command_error
    from backend.ws.conversation_activity import live_sessions

    path = str(data.get("path") or "").strip()
    if not path:
        await emit_command_error(session, "workspace.recent.remove", "Path is required")
        return True
    workspace_roots = await asyncio.to_thread(workspace_project_roots, path)
    owners = live_sessions(session)
    # Source removeLocal detaches project membership before deleting the project;
    # a failed metadata write on EITHER store must leave the other consistent for retry.
    repositories = {owner.conversation_repo.storage_root: owner.conversation_repo for owner in owners}
    previous_memberships: list[tuple[Any, list[tuple[str, str]]]] = []
    membership_changed = set()
    for repository in repositories.values():
        snapshot_before: list[tuple[str, str]] = []
        try:
            list_fn = getattr(repository, "list_conversations", None)
            if callable(list_fn):
                for conv in await to_thread_cancel_safe(list_fn):
                    cid = str(getattr(conv, "id", "") or "")
                    pid = str(getattr(conv, "project_id", "") or "")
                    if cid and pid:
                        snapshot_before.append((cid, pid))
        except Exception:
            snapshot_before = []
        changed = await to_thread_cancel_safe(repository.remove_project_memberships, path, workspace_roots)
        if changed:
            membership_changed.add(repository.storage_root)
            if snapshot_before:
                previous_memberships.append((repository, snapshot_before))
    try:
        removed, payload = await to_thread_cancel_safe(remove_workspace_recent, path)
    except RecentProjectPersistenceError:
        logger.exception("Failed to persist removal of recent workspace metadata")
        # Roll back any detached project memberships so state truly remains unchanged.
        for repository, prior_items in previous_memberships:
            for cid, prev_pid in prior_items:
                try:
                    current = await to_thread_cancel_safe(repository.get_conversation_summary, cid)
                    if current is not None and not str(getattr(current, "project_id", "") or ""):
                        await to_thread_cancel_safe(repository.set_conversation_project, cid, prev_pid)
                except Exception:
                    logger.warning("Failed to roll back project membership for %s", cid, exc_info=True)
        await session.emit_command_result(
            "workspace.recent.remove",
            "Recent workspace metadata could not be saved; the list was left unchanged and no project files were touched.",
            level="error",
            data={"path": path, "reason": "persistence_failed", "retryable": True},
        )
        return True
    for owner in owners:
        if owner.is_connected and owner.conversation_repo.storage_root in membership_changed:
            await owner.send_conversation_list()
    sections_changed = set()
    for repository in repositories.values():
        if await to_thread_cancel_safe(repository.thread_sections.remove_project, path):
            sections_changed.add(repository.storage_root)
    # Chat selection and running execution remain with their original owner.
    for owner in owners:
        if owner.is_connected and owner.conversation_repo.storage_root in sections_changed:
            await owner.send_conversation_list()
    await publish_project_metadata(payload, sessions=owners)
    await session.emit_command_result(
        "workspace.recent.remove",
        "Recent workspace entry removed." if removed else "Recent workspace entry was already absent.",
        level="success",
        data={"path": path, "removed": removed},
    )
    return True


async def handle_workspace_recent_clear(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.workspace_service import clear_workspace_recent, list_workspace_recent_payload
    from backend.services.workspace_history import workspace_project_roots
    from backend.services.thread_metadata_service import publish_project_metadata
    from backend.workspace.recent_projects import RecentProjectPersistenceError
    from backend.ws.conversation_activity import live_sessions

    existing_paths: list[str] = []
    try:
        existing_payload = await to_thread_cancel_safe(list_workspace_recent_payload)
        for item in existing_payload.get("projects") or []:
            if isinstance(item, dict) and str(item.get("path") or "").strip():
                existing_paths.append(str(item["path"]).strip())
    except Exception:
        existing_paths = []
    try:
        removed, payload = await to_thread_cancel_safe(clear_workspace_recent)
    except RecentProjectPersistenceError:
        logger.exception("Failed to persist clearing recent workspace metadata")
        await session.emit_command_result(
            "workspace.recent.clear",
            "Recent workspace metadata could not be saved; the list was left unchanged and no project files were touched.",
            level="error",
            data={"reason": "persistence_failed", "retryable": True},
        )
        return True
    owners = live_sessions(session)
    repositories = {owner.conversation_repo.storage_root: owner.conversation_repo for owner in owners}
    changed_repos: set[Any] = set()
    for path in existing_paths:
        roots = await asyncio.to_thread(workspace_project_roots, path)
        for repository in repositories.values():
            if await to_thread_cancel_safe(repository.remove_project_memberships, path, roots):
                changed_repos.add(repository.storage_root)
            if await to_thread_cancel_safe(repository.thread_sections.remove_project, path):
                changed_repos.add(repository.storage_root)
    for owner in owners:
        if owner.is_connected and owner.conversation_repo.storage_root in changed_repos:
            await owner.send_conversation_list()
    await publish_project_metadata(payload, sessions=owners)
    await session.emit_command_result(
        "workspace.recent.clear",
        "Recent workspace list cleared.",
        level="success",
        data={"removed_count": removed},
    )
    return True


async def handle_workspace_set(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Desktop "open folder" activation.

    The renderer sends the path as ``path``; extensions and restored state use
    the ``workspace_root``/``workspaceRoot`` spellings, so all three are accepted
    here and normalized before the shared activation path runs.
    """

    path_str = str(
        data.get("path")
        or data.get("workspace_root")
        or data.get("workspaceRoot")
        or ""
    ).strip()
    return await _activate_workspace_for_command(
        session,
        {**data, "path": path_str},
        command="workspace.set",
    )


async def handle_git_pr_status(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.workspace_service import fetch_git_pr_status_payload
    from backend.ws.command_results import emit_command_error

    try:
        scope = resolve_command_scope(session, data)
        payload = await fetch_git_pr_status_payload(scope.workspace_root)
    except ValueError as exc:
        await emit_command_error(session, "git.pr_status", exc)
        return True
    scope.apply(payload)
    await session.send_payload(
        payload,
        log_context="git.pr_status",
    )
    await _start_pr_auto_fix_if_needed(
        session,
        payload,
        conversation_id=scope.conversation_id,
    )
    return True


async def _start_pr_auto_fix_if_needed(
    session: "WebSocketSession",
    payload: dict[str, Any],
    *,
    conversation_id: str = "",
) -> None:
    automation = payload.get("automation") if isinstance(payload.get("automation"), dict) else {}
    if not automation.get("auto_fix"):
        return
    conversation_id = str(conversation_id or "").strip()
    if not conversation_id:
        return
    signatures = session.__dict__.setdefault("_pr_auto_fix_signatures", {})
    if not isinstance(signatures, dict):
        signatures = {}
        session._pr_auto_fix_signatures = signatures
    pr = payload.get("pr") if isinstance(payload.get("pr"), dict) else {}
    checks = payload.get("checks") if isinstance(payload.get("checks"), list) else []
    failed = [check for check in checks if isinstance(check, dict) and str(check.get("status") or "").lower() in {"failure", "failed", "error", "cancelled", "canceled"}]
    if not pr or not failed:
        signatures.pop(conversation_id, None)
        if getattr(session, "active_conversation_id", "") == conversation_id:
            session.last_pr_auto_fix_signature = ""
        return
    # Check ONLY the target conversation instead of blocking on unrelated sessions.
    run_manager = session.run_manager
    target_busy = (
        conversation_id in getattr(run_manager, "run_tasks", {})
        or (
            callable(getattr(run_manager, "has_pending_lifecycle_cleanup", None))
            and run_manager.has_pending_lifecycle_cleanup(conversation_id)
        )
    )
    if target_busy:
        return
    signature = f"{pr.get('number')}:{','.join(sorted(str(check.get('name') or '') for check in failed))}"
    if signatures.get(conversation_id) == signature:
        return
    failed_names = ", ".join(str(check.get("name") or "CI check") for check in failed)
    prompt = (
        f"PR #{pr.get('number')} has failing checks: {failed_names}. "
        "Inspect the failures, implement the smallest correct fix, run the relevant verification, and summarize the result."
    )
    started = await session.start_agent_run(
        prompt,
        conversation_id=conversation_id,
        metadata={"source": "pr_auto_fix", "pr_number": pr.get("number")},
    )
    if started is False:
        return
    signatures[conversation_id] = signature
    if getattr(session, "active_conversation_id", "") == conversation_id:
        session.last_pr_auto_fix_signature = signature


async def handle_git_pr_automation_set(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.workspace_service import set_git_pr_automation_payload
    from backend.ws.command_results import emit_command_error

    try:
        scope = resolve_command_scope(session, data)
        payload = await set_git_pr_automation_payload(scope.workspace_root, data)
    except ValueError as exc:
        await emit_command_error(session, "git.pr_automation.set", exc)
        return True
    scope.apply(payload)
    await session.send_payload(payload, log_context="git.pr_status")
    return True


HANDLERS: dict[str, Any] = {
    "workspace.import": handle_workspace_import,
    "workspace.switch": handle_workspace_switch,
    "workspace.recent": handle_workspace_recent,
    "workspace.recent.remove": handle_workspace_recent_remove,
    "workspace.recent.clear": handle_workspace_recent_clear,
    "workspace.set": handle_workspace_set,
    "git.pr_status": handle_git_pr_status,
    "git.pr_automation.set": handle_git_pr_automation_set,
}
