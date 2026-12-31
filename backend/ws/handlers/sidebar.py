"""Codex desktop pin/read state and thread project-membership commands."""
from __future__ import annotations

import asyncio
import logging
from typing import Any

from backend.async_cleanup import to_thread_cancel_safe
from backend.atomic_io import canonical_file_path_key
from backend.workspace.recent_projects import RecentProjectStore
from backend.ws.command_results import emit_command_error
from backend.ws.handlers.conversation import _broadcast_conversation_lists
from backend.ws.conversation_activity import live_sessions
from backend.ws.lifecycle_scope import handoff_command_lifecycle_prefix
from backend.conversations.read_state import ReadStateConflict

logger = logging.getLogger(__name__)


def _require_bool(data: dict[str, Any], field: str) -> bool:
    if field not in data or not isinstance(data.get(field), bool):
        raise ValueError(f"{field} must be a boolean")
    return bool(data[field])


def _require_non_empty_str(data: dict[str, Any], field: str) -> str:
    value = data.get(field)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} must be a non-empty string")
    return value


def _require_str(data: dict[str, Any], field: str) -> str:
    if field not in data or not isinstance(data.get(field), str):
        raise ValueError(f"{field} must be a string")
    return str(data[field])


def _require_optional_str(data: dict[str, Any], field: str) -> str | None:
    if field not in data:
        raise ValueError(f"{field} is required")
    value = data.get(field)
    if value is not None and not isinstance(value, str):
        raise ValueError(f"{field} must be a string or null")
    return value


def _require_str_list(data: dict[str, Any], field: str) -> list[str]:
    value = data.get(field)
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise ValueError(f"{field} must be a list of strings")
    return value


async def _publish(
    session,
    command: str,
    record,
    *,
    extra_data: dict[str, Any] | None = None,
) -> bool:
    if record is None:
        await emit_command_error(session, command, "Conversation not found")
        return True
    errors = await _broadcast_conversation_lists(session)
    payload_data = {
        "conversation_id": record.id,
        "revision": record.revision,
        "pinned": record.pinned,
        "pinned_at": record.pinned_at,
        "has_unread_turn": record.has_unread_turn,
        "project_id": record.project_id,
        "projection_errors": errors,
        **(extra_data or {}),
    }
    await session.emit_command_result(
        command,
        "Sidebar metadata updated.",
        level="warning" if errors else "success",
        data=payload_data,
    )
    return True


async def handle_pin(session, data: dict[str, Any]) -> bool:
    pinned = _require_bool(data, "pinned")
    conversation_id = _require_non_empty_str(data, "conversation_id")
    before_conversation_id = data.get("before_conversation_id")
    if before_conversation_id is not None and not isinstance(before_conversation_id, str):
        raise ValueError("before_conversation_id must be a string")
    restore_section_id = data.get("restore_section_id")
    if restore_section_id is not None and not isinstance(restore_section_id, str):
        raise ValueError("restore_section_id must be a string")
    before_section_item_key = data.get("before_section_item_key")
    if before_section_item_key is not None and not isinstance(before_section_item_key, str):
        raise ValueError("before_section_item_key must be a string")
    previous_section_item_keys = data.get("previous_section_item_keys")
    if previous_section_item_keys is not None and (
        not isinstance(previous_section_item_keys, list)
        or not all(isinstance(item, str) for item in previous_section_item_keys)
    ):
        raise ValueError("previous_section_item_keys must be a list of strings")

    thread_sections = getattr(session.conversation_repo, "thread_sections", None)
    previous_placement = None
    if pinned and thread_sections is not None and hasattr(thread_sections, "find_thread_placement"):
        previous_placement = await to_thread_cancel_safe(thread_sections.find_thread_placement, conversation_id)

    if before_conversation_id is not None:
        record = await to_thread_cancel_safe(
            session.conversation_repo.set_conversation_pinned,
            conversation_id,
            pinned,
            before_conversation_id=before_conversation_id,
        )
    else:
        record = await to_thread_cancel_safe(
            session.conversation_repo.set_conversation_pinned,
            conversation_id,
            pinned,
        )

    extra_data: dict[str, Any] = {}
    if previous_placement is not None:
        extra_data["previous_section_id"] = previous_placement["section_id"]
        extra_data["previous_section_item_keys"] = previous_placement["item_keys"]

    if (
        record is not None
        and not pinned
        and restore_section_id
        and thread_sections is not None
        and hasattr(thread_sections, "restore_thread_placement")
    ):
        try:
            restored = await to_thread_cancel_safe(
                thread_sections.restore_thread_placement,
                conversation_id,
                restore_section_id,
                before_item_key=before_section_item_key,
                previous_item_keys=previous_section_item_keys,
            )
            extra_data["section_restored"] = bool(restored)
        except Exception as exc:
            logger.warning(
                "Failed to restore section %s after unpinning %s: %s",
                restore_section_id,
                conversation_id,
                exc,
            )
            extra_data["section_restored"] = False
            extra_data["restore_section_error"] = str(exc)

    return await _publish(
        session,
        "conversation.pin.set",
        record,
        extra_data=extra_data or None,
    )


async def handle_read_state(session, data: dict[str, Any]) -> bool:
    return await _handle_read_state(session, data, command="conversation.read_state.set")


async def handle_thread_read_state(session, data: dict[str, Any]) -> bool:
    raw_operation = data.get("operation")
    if not isinstance(raw_operation, dict):
        raise ValueError("operation must be an object with a type field")
    operation = raw_operation.get("type")
    if operation not in {"read", "unread"}:
        raise ValueError("operation.type must be read or unread")
    thread_id = _require_non_empty_str(data, "threadId")
    expected_revision = _require_non_empty_str(data, "expectedRevision")
    thread = await to_thread_cancel_safe(session.conversation_repo.get_conversation_summary, thread_id)
    if thread is None or thread.conversation_type != "main" or thread.thread_source != "user":
        await emit_command_error(session, "thread/readState/update", "Thread read state unavailable")
        return True
    return await _handle_read_state(
        session,
        {
            "conversation_id": thread_id,
            "has_unread_turn": operation == "unread",
            "expected_revision": expected_revision,
        },
        command="thread/readState/update",
    )


async def _handle_read_state(session, data: dict[str, Any], *, command: str) -> bool:
    has_unread_turn = _require_bool(data, "has_unread_turn")
    expected = data.get("expected_revision")
    if not isinstance(expected, str) or not expected:
        raise ValueError("expected_revision must be a non-empty read-state revision")
    conversation_id = _require_non_empty_str(data, "conversation_id")
    try:
        record = await to_thread_cancel_safe(
            session.conversation_repo.set_conversation_read_state,
            conversation_id,
            has_unread_turn,
            expected_revision=expected,
        )
    except ReadStateConflict as error:
        await session.emit_command_result(command, str(error), level="error", data={
            "conversation_id": conversation_id, "reason": "readStateConflict", "readState": error.read_state,
            "revision": error.metadata_revision})
        return True
    if record is None:
        await emit_command_error(session, command, "Conversation not found")
        return True
    # The mutation is durable. A read receipt changes no navigation, ordering,
    # or transcript; do not hold the next send behind full list hydration.
    await handoff_command_lifecycle_prefix()
    payload = {
        "type": "thread/readState/changed", "conversation_id": record.id,
        "threadId": record.id, "readState": record.read_state, "revision": record.revision,
    }
    readers = [owner for owner in live_sessions(session) if owner.is_connected]
    results = await asyncio.gather(*(owner.send_payload(payload, log_context="thread/readState/changed",
        wait_for_delivery=False) for owner in readers), return_exceptions=True)
    errors = [owner.session_id for owner, result in zip(readers, results) if isinstance(result, BaseException) or not result]
    await session.emit_command_result(command, "Read state updated.",
        level="warning" if errors else "success", data={"conversation_id": record.id,
            "readState": record.read_state, "revision": record.revision,
            "has_unread_turn": record.has_unread_turn, "projection_errors": errors})
    return True


async def handle_pin_reorder(session, data: dict[str, Any]) -> bool:
    command = "conversation.pin.reorder"
    try:
        moved_id = _require_non_empty_str(data, "moved_conversation_id")
        before_id = _require_optional_str(data, "before_conversation_id")
        visible_ids = _require_str_list(data, "visible_conversation_ids")
        identifiers = await to_thread_cancel_safe(
            session.conversation_repo.reorder_pinned_conversations,
            moved_id,
            before_id,
            visible_ids,
        )
    except ValueError as error:
        await emit_command_error(session, command, error)
        return True
    errors = await _broadcast_conversation_lists(session)
    await session.emit_command_result(command, "Pinned order updated.", level="warning" if errors else "success",
        data={"pinned_conversation_ids": identifiers, "pinned_sort_mode": "manual", "projection_errors": errors})
    return True


async def handle_project(session, data: dict[str, Any]) -> bool:
    project_id = _require_str(data, "project_id")
    conversation_id = _require_non_empty_str(data, "conversation_id")
    if project_id:
        # Source checks that the requested project exists. Membership does not
        # register an execution root or grant file access to its directory.
        projects = await to_thread_cancel_safe(RecentProjectStore().list)
        project = next((item for item in projects if canonical_file_path_key(item.path) == canonical_file_path_key(project_id)), None)
        if project is None:
            await emit_command_error(session, "conversation.project.set", f"Project not found: {project_id}", data={"conversation_id": conversation_id})
            return True
        project_id = project.path
    record = await to_thread_cancel_safe(session.conversation_repo.set_conversation_project, conversation_id, project_id)
    return await _publish(session, "conversation.project.set", record)


async def _publish_order(session, command: str) -> bool:
    errors = await _broadcast_conversation_lists(session)
    await session.emit_command_result(command, "", level="warning" if errors else "success",
        data={"projection_errors": errors})
    return True


async def handle_sort_mode(session, data: dict[str, Any]) -> bool:
    command = "sidebar.sort.set"
    try:
        mode = _require_non_empty_str(data, "mode")
        scope = data.get("scope")
        if scope == "pinned":
            if "project_thread_seeds" in data:
                raise ValueError("Pinned sorting does not accept project_thread_seeds")
            await to_thread_cancel_safe(session.conversation_repo.set_pinned_sort_mode, mode)
        elif scope == "projects":
            if "project_thread_seeds" not in data:
                raise ValueError("project_thread_seeds is required")
            await to_thread_cancel_safe(session.conversation_repo.set_sidebar_project_sort_mode, mode, data["project_thread_seeds"])
        elif scope == "chats":
            if "project_thread_seeds" in data:
                raise ValueError("Chat sorting does not accept project_thread_seeds")
            await to_thread_cancel_safe(session.conversation_repo.set_sidebar_chat_sort_mode, mode)
        elif scope == "section":
            if "project_thread_seeds" in data:
                raise ValueError("Section sorting does not accept project_thread_seeds")
            section_id = _require_non_empty_str(data, "section_id")
            await to_thread_cancel_safe(session.conversation_repo.set_section_sort_mode, section_id, mode)
        elif scope is None:
            if "project_thread_seeds" not in data:
                raise ValueError("project_thread_seeds is required")
            await to_thread_cancel_safe(session.conversation_repo.set_sidebar_sort_mode, mode, data["project_thread_seeds"])
        else:
            raise ValueError("Unknown sidebar sort scope")
    except ValueError as error:
        await emit_command_error(session, command, error)
        return True
    return await _publish_order(session, command)


async def handle_project_reorder(session, data: dict[str, Any]) -> bool:
    command = "sidebar.project.reorder"
    opened = await to_thread_cancel_safe(RecentProjectStore().list)
    try:
        moved_project_id = _require_non_empty_str(data, "moved_project_id")
        before_project_id = _require_optional_str(data, "before_project_id")
        visible_project_ids = _require_str_list(data, "visible_project_ids")
        await to_thread_cancel_safe(
            session.conversation_repo.reorder_sidebar_projects,
            moved_project_id,
            before_project_id,
            visible_project_ids,
            [item.path for item in opened],
        )
    except ValueError as error:
        await emit_command_error(session, command, error)
        return True
    return await _publish_order(session, command)


async def _handle_thread_reorder(session, data: dict[str, Any], *, command: str, project_id: str | None) -> bool:
    try:
        moved_id = _require_non_empty_str(data, "moved_conversation_id")
        before_id = _require_optional_str(data, "before_conversation_id")
        visible_ids = _require_str_list(data, "visible_conversation_ids")
        await to_thread_cancel_safe(
            session.conversation_repo.reorder_sidebar_threads,
            project_id,
            moved_id,
            before_id,
            visible_ids,
        )
    except ValueError as error:
        await emit_command_error(session, command, error)
        return True
    return await _publish_order(session, command)


async def handle_project_thread_reorder(session, data: dict[str, Any]) -> bool:
    project_id = _require_str(data, "project_id")
    return await _handle_thread_reorder(session, data, command="sidebar.project.thread.reorder", project_id=project_id)


async def handle_recent_reorder(session, data: dict[str, Any]) -> bool:
    return await _handle_thread_reorder(session, data, command="sidebar.recent.reorder", project_id=None)


HANDLERS = {
    "conversation.pin.set": handle_pin,
    "conversation.pin.reorder": handle_pin_reorder,
    "conversation.read_state.set": handle_read_state,
    "thread/readState/update": handle_thread_read_state,
    "conversation.project.set": handle_project,
    "sidebar.sort.set": handle_sort_mode,
    "sidebar.project.reorder": handle_project_reorder,
    "sidebar.project.thread.reorder": handle_project_thread_reorder,
    "sidebar.recent.reorder": handle_recent_reorder,
}
