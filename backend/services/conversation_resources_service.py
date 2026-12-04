from __future__ import annotations

import mimetypes
from datetime import datetime
from pathlib import PurePosixPath
from typing import Any

from backend.services.chat_api_service import ChatApiServiceError
from backend.owner_scope import canonical_workspace_root


def _repository_read(operation, conversation_id: str):
    # The repository rejects malformed identifiers with ValueError; that is a
    # client contract error, not a storage failure.
    try:
        return operation(conversation_id)
    except ValueError as error:
        raise ChatApiServiceError(409, str(error)) from error


def conversation_resource_page(
    *, session_id: str, conversation_id: str, ws_manager: Any,
    after: str = "", limit: int = 60, query: str = "", kind: str = "all", expected_workspace_root: str | None = None,
) -> dict[str, Any]:
    session = ws_manager.get_session(session_id)
    if session is None:
        raise ChatApiServiceError(404, "Session is not connected.")
    conversation = _repository_read(session.conversation_repo.get_conversation, conversation_id)
    if conversation is None or conversation.archived:
        raise ChatApiServiceError(404, "Conversation is not available.")
    workspace_root = str(session.session_lifecycle.workspace_root_for_conversation(conversation) or "")
    if expected_workspace_root is not None and canonical_workspace_root(expected_workspace_root) != canonical_workspace_root(workspace_root):
        raise ChatApiServiceError(409, "The conversation workspace changed. Refresh its resources.")
    from backend.services.chat_api_service import transcript_attachment_ids

    referenced_attachments = transcript_attachment_ids(conversation.transcript)
    attachment_failures: list[tuple[str, Exception]] = []
    uncommitted_draft_ids: set[str] = set()
    visible_attachments: list[tuple[str, dict[str, Any]]] = []
    for artifact_id, metadata in session.attachment_store.list_metadata(
        conversation_id=conversation_id, workspace_root=workspace_root, read_errors=attachment_failures,
    ):
        if metadata.get("draft") is True and artifact_id not in referenced_attachments:
            uncommitted_draft_ids.add(artifact_id)
            continue
        visible_attachments.append((artifact_id, metadata))

    items: dict[str, dict[str, Any]] = {}
    artifact_failures: list[tuple[str, Exception]] = []
    for meta in session.artifact_store.list_artifacts(
        conversation_id=conversation_id, workspace_root=workspace_root, read_errors=artifact_failures,
    ):
        if meta.artifact_id in uncommitted_draft_ids:
            continue
        items[f"artifact:{meta.artifact_id}"] = {
            "id": f"artifact:{meta.artifact_id}", "artifact_id": meta.artifact_id,
            "source": "artifact", "kind": meta.type, "name": meta.source or meta.artifact_id,
            "media_type": meta.media_type, "size_bytes": meta.size,
            "occurred_at": meta.created_at * 1000, "execution_result": False,
        }
    for artifact_id, metadata in visible_attachments:
        attachment = metadata.get("attachment", {})
        items[f"attachment:{artifact_id}"] = {
            "id": f"attachment:{artifact_id}", "artifact_id": artifact_id,
            "source": "attachment", "kind": "attachment", "name": attachment.get("file_name") or attachment.get("title") or artifact_id,
            "media_type": attachment.get("media_type", ""), "size_bytes": attachment.get("size_bytes", 0),
            "occurred_at": metadata.get("created_at", 0) * 1000, "execution_result": False,
        }
    for message in conversation.transcript:
        records = [("artifact", record) for record in message.get("artifacts", [])]
        records += [("attachment", record) for record in message.get("attachmentRefs", [])]
        records += [("workspace", record) for record in message.get("reply_attachments", [])]
        tools = list(message.get("tool_calls", []))
        tools += [block["record"] for block in message.get("blocks", []) if block.get("type") == "tool_call"]
        for tool in tools:
            records.append(("artifact", {
                "artifactId": tool.get("artifactId") or tool.get("artifact_id"),
                "summary": tool.get("displaySummary") or tool.get("display_summary") or tool.get("summary"),
                "mediaType": tool.get("artifactMediaType") or tool.get("artifact_media_type"),
                "executionResult": tool.get("name") in {"tool_exec", "tool_wait"}
                    and (tool.get("artifactKind") or tool.get("artifact_kind") or "") in {"", "text", "json"},
            }))
            records += [("workspace", file) for file in tool.get("outputFiles", tool.get("output_files", []))]
        for source, record in records:
            artifact_id = record.get("artifactId") or record.get("artifact_id") or record.get("docId") or record.get("id")
            path = record.get("path", "") if source == "workspace" else ""
            key = f"workspace:{path}" if source == "workspace" else f"{source}:{artifact_id}"
            if source == "workspace" and path:
                items.setdefault(key, {
                    "id": key, "source": source, "kind": "file", "name": PurePosixPath(path.replace("\\", "/")).name,
                    "path": path, "media_type": mimetypes.guess_type(path)[0] or "text/plain",
                    "size_bytes": record.get("size", 0), "execution_result": False,
                })
            if key not in items:
                continue
            item = items[key]
            name = record.get("name") or record.get("summary")
            if name:
                item["name"] = name
            media_type = record.get("mediaType") or record.get("media_type")
            if media_type:
                item["media_type"] = media_type
            timestamp = message.get("timestamp", item.get("occurred_at", 0))
            occurred_at = datetime.fromisoformat(timestamp.replace("Z", "+00:00")).timestamp() * 1000 if isinstance(timestamp, str) else timestamp
            item.update({"message_id": message["id"], "turn_id": message.get("turn_id", message.get("turnId", "")),
                         "occurred_at": occurred_at})
            item["execution_result"] = item["execution_result"] or bool(record.get("executionResult"))
    needle = query.strip().casefold()
    visible = []
    for item in items.values():
        item.update({"conversation_id": conversation_id, "workspace_root": workspace_root})
        image = str(item["media_type"]).startswith("image/")
        media_type = str(item["media_type"])
        execution = item["execution_result"] and not image and (not media_type or media_type.startswith("text/") or media_type == "application/json")
        item["execution_result"] = execution
        matches_kind = kind == "all" or kind == "image" and image or kind == "attachment" and item["source"] == "attachment" or kind == "execution" and execution or kind == "file" and item["source"] != "attachment" and not image and not execution
        if not matches_kind:
            continue
        if needle and needle not in f"{item['name']} {item.get('path', '')} {item.get('turn_id', '')}".casefold():
            continue
        visible.append(item)
    visible.sort(key=lambda item: (item.get("occurred_at", 0), item["id"]), reverse=True)
    start = next((index + 1 for index, item in enumerate(visible) if item["id"] == after), 0) if after else 0
    if after and start == 0:
        raise ChatApiServiceError(409, "The resource page changed. Refresh the list.")
    page = visible[start:start + limit]
    # A malformed record cannot establish its owner. Report the incomplete
    # inventory without disclosing another workspace's ids or local paths.
    read_errors = [{
        "artifact_id": "", "error_type": type(error).__name__,
        "message": f"附件记录无法读取（{type(error).__name__}）；部分资源可能未列出。",
    } for _, error in attachment_failures]
    read_errors.extend({
        "artifact_id": "", "error_type": type(error).__name__,
        "message": f"产物记录无法读取（{type(error).__name__}）；部分资源可能未列出。",
    } for _, error in artifact_failures)
    return {"conversation_id": conversation_id, "workspace_root": workspace_root, "items": page,
            "total": len(visible), "has_more": start + len(page) < len(visible), "after": page[-1]["id"] if page else "",
            "read_errors": read_errors}


def _candidate_background_sessions(session: Any, ws_manager: Any | None = None) -> list[Any]:
    """Collect the requester session plus any live or retained execution hosts."""
    candidates: list[Any] = [session]
    manager = ws_manager if ws_manager is not None else getattr(session, "ws_manager", None)
    if manager is not None and callable(getattr(manager, "resource_sessions", None)):
        extra = list(manager.resource_sessions())
    else:
        extra = ()
    seen = {id(session)}
    for candidate in extra:
        if candidate is None or id(candidate) in seen:
            continue
        seen.add(id(candidate))
        candidates.append(candidate)
    return candidates


def resolve_background_command_owner(
    session: Any,
    conversation_id: str,
    command_id: str,
    *,
    ws_manager: Any | None = None,
) -> tuple[Any, Any] | None:
    """Resolve the active or retained session owning one conversation's command."""
    for owner in _candidate_background_sessions(session, ws_manager):
        manager = getattr(owner, "background_manager", None)
        if manager is None:
            continue
        command = manager.get_status(command_id, conversation_id=conversation_id)
        if command is not None:
            return owner, command
    return None


def background_command_detail(
    session: Any,
    conversation_id: str,
    command_id: str,
    *,
    cursor: int,
    max_chars: int,
    ws_manager: Any | None = None,
) -> dict[str, Any]:
    conversation = _repository_read(session.conversation_repo.get_conversation_summary, conversation_id)
    if conversation is None or conversation.archived:
        raise ChatApiServiceError(404, "Conversation is not available.")
    resolved = resolve_background_command_owner(
        session,
        conversation_id,
        command_id,
        ws_manager=ws_manager,
    )
    if resolved is None:
        from backend.terminal.task_persistence import (
            child_is_live,
            find_persisted_task_for_conversation,
            process_identity_matches,
        )
        from backend.terminal.task_output import get_task_output_path, read_task_output_chunk

        candidates = _candidate_background_sessions(session, ws_manager)
        preferred_ids = [
            sid
            for candidate in candidates
            if isinstance((sid := getattr(candidate, "session_id", None)), str) and sid.strip()
        ]
        persisted = find_persisted_task_for_conversation(
            conversation_id,
            command_id,
            preferred_session_ids=preferred_ids,
        )
        if persisted is None:
            raise ChatApiServiceError(404, "Background command was not found in this conversation.")
        owner_session_id, saved = persisted
        cleanup_pending = bool(saved.cleanup_pending)
        cleanup_reason = saved.cleanup_reason
        if saved.status == "running" and not cleanup_pending:
            legacy_record = saved.owner_pid is None or saved.owner_start_time is None
            owner_alive = process_identity_matches(saved.owner_pid, saved.owner_start_time)
            child_alive = child_is_live(saved)
            if saved.executor_remote or ((legacy_record or owner_alive is not True) and child_alive is not False):
                cleanup_pending = True
                cleanup_reason = cleanup_reason or (
                    "executor_session_unavailable" if saved.executor_remote else "background_owner_exited"
                )
        output_path = get_task_output_path(owner_session_id, conversation_id, command_id)
        output, next_cursor, has_more = read_task_output_chunk(output_path, cursor, max_chars)
        return {"command_id": saved.task_id, "command": saved.command, "description": saved.description,
                "cwd": saved.cwd, "status": "unknown", "exit_code": None,
                "started_at": saved.started_at, "completed_at": saved.cleanup_completed_at,
                "conversation_id": conversation_id, "cleanup_pending": cleanup_pending,
                "cleanup_reason": cleanup_reason, "cleanup_error": {}, "managed": False,
                "output": output, "next_cursor": next_cursor, "has_more": has_more}
    owner, command = resolved
    output, next_cursor, has_more, _ = owner.background_manager.get_output_chunk(
        command_id, conversation_id=conversation_id, cursor=cursor, max_chars=max_chars,
    )
    return {**command.to_dict(), "managed": True, "output": output, "next_cursor": next_cursor, "has_more": has_more}


def stop_persisted_background_command(
    session: Any,
    conversation_id: str,
    command_id: str,
    *,
    ws_manager: Any | None = None,
) -> tuple[bool, Any | None]:
    """Reconcile and terminate an orphaned persisted command when no live owner exists."""
    from backend.terminal.task_persistence import (
        find_persisted_task_for_conversation,
        reconcile_persisted_task,
    )

    conversation = _repository_read(session.conversation_repo.get_conversation_summary, conversation_id)
    if conversation is None or conversation.archived:
        raise ChatApiServiceError(404, "Conversation is not available.")
    candidates = _candidate_background_sessions(session, ws_manager)
    preferred_ids = [
        sid
        for candidate in candidates
        if isinstance((sid := getattr(candidate, "session_id", None)), str) and sid.strip()
    ]
    persisted = find_persisted_task_for_conversation(
        conversation_id,
        command_id,
        preferred_session_ids=preferred_ids,
    )
    if persisted is None:
        raise ChatApiServiceError(404, "Background command was not found in this conversation.")
    owner_session_id, saved = persisted
    reconciled, stopped, foreign_live_owner = reconcile_persisted_task(owner_session_id, saved.task_id)
    if foreign_live_owner:
        raise ChatApiServiceError(
            409,
            "Background command is owned by another live MiniCode process and cannot be stopped from this session.",
        )
    return stopped, reconciled
