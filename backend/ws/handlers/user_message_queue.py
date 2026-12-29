from __future__ import annotations

import asyncio
from dataclasses import replace
from typing import TYPE_CHECKING, Any

from backend.agent.message import AgentEvent, UserCommand
from backend.api.i18n import session_locale, t_api
from backend.conversations.visualization_passive_context import normalize_turn_context
from backend.ws.command_results import emit_command_error
from backend.ws.conversation_stream import response_origin
from backend.ws.durable_user_queue import DurableUserMessageQueue
from backend.ws.utils import USER_INPUT_METADATA_KEYS, normalize_attachment_payloads, normalize_user_input_metadata

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession


def _queue_owner(session, data: dict[str, Any]) -> str:
    conversation_id = data.get("conversation_id")
    if not isinstance(conversation_id, str) or not conversation_id:
        raise ValueError("conversation_id is required")
    if session.conversation_repo.get_conversation_summary(conversation_id) is None:
        raise ValueError("The queued conversation no longer exists")
    return conversation_id


def _queue_payload(session, conversation_id: str, data: dict[str, Any]) -> dict[str, Any]:
    content = data.get("content")
    if not isinstance(content, str):
        raise ValueError("content must be a string")
    payload = {"content": content, "attachments": normalize_attachment_payloads(data.get("attachments", [])),
        **normalize_user_input_metadata(data), **normalize_turn_context(data)}
    conversation = session.conversation_repo.get_conversation_summary(conversation_id)
    workspace = str(session.session_lifecycle.workspace_root_for_conversation(conversation) or "")
    unavailable = [item for item in payload["attachments"] if session.attachment_store.get_payload(item["artifact_id"],
        conversation_id=conversation_id, workspace_root=workspace) is None]
    if unavailable:
        from backend.agent.attachment_policy import AttachmentUnavailableError
        raise ValueError(str(AttachmentUnavailableError(unavailable)))
    refs = payload.get("context_refs", [])
    payload["skills"] = [{"name": item["name"], "path": item["path"]}
        for item in refs if item["kind"] == "skill" and item.get("path")]
    payload["plugins"] = [{"config_name": item.get("configName", item["name"]), "path": item.get("path", "")}
        for item in refs if item["kind"] == "plugin"]
    record = session.conversation_repo.get_conversation(conversation_id)
    payload["_guardian_acceptance_order"] = session.guardian_host_for_conversation(conversation_id,
        evidence_checkpoint=record.context_snapshot.get("guardian_evidence")).evidence.reserve_order()
    return payload


async def _publish_queue(session, conversation_id: str, *, updated_message_id: str = "") -> None:
    for row in session.run_manager.queued_user_message_snapshot(conversation_id):
        event = AgentEvent.user_message_queue_updated(status="queued", conversation_id=conversation_id,
            message_id=row["message_id"], user_message_id=row["user_message_id"], position=row["position"],
            paused=row["paused"], reason="queue_updated" if row["message_id"] == updated_message_id else "queue_reordered")
        event.data["input"] = {key: row[key] for key in ("content", "attachments", *USER_INPUT_METADATA_KEYS, "metadata") if key in row}
        await session.send_event(event)


async def _emit_user_queue_state(session: "WebSocketSession", conversation_id: str) -> None:
    for item in session.run_manager.queued_user_message_snapshot(conversation_id):
        await session.send_event(AgentEvent.user_message_queue_updated(
            status="queued", conversation_id=conversation_id,
            message_id=item["message_id"], user_message_id=item["user_message_id"],
            position=item["position"], paused=item["paused"],
        ))


async def handle_queue_add(session, data: dict[str, Any]) -> bool:
    command = "user_message.queue.add"
    try:
        conversation_id = _queue_owner(session, data)
        for key in ("message_id", "user_message_id", "client_command_id"):
            if not isinstance(data.get(key), str) or not data[key]:
                raise ValueError(f"{key} is required")
        with session.run_manager.attachment_guard():
            payload = {**_queue_payload(session, conversation_id, data), "conversation_id": conversation_id,
                "assistant_message_id": data["message_id"], "user_message_id": data["user_message_id"],
                "client_command_id": data["client_command_id"],
                "_client_queue_key": DurableUserMessageQueue.queue_key_for_session(response_origin(data["client_command_id"]) or session.session_id),
                "_submitted_content": data["content"]}
            session.run_manager.add_queued_user_message(conversation_id, UserCommand(type="user_message", data=payload),
                replaces_message_id=str(data.get("replaces_message_id") or ""))
    except ValueError as exc:
        await emit_command_error(session, command, exc)
        return True
    await _publish_queue(session, conversation_id, updated_message_id=data["message_id"])
    await session.emit_command_result(command, "", level="success", data={"conversation_id": conversation_id,
        "message_id": data["message_id"], "assistant_message_id": data["message_id"], "user_message_id": data["user_message_id"], "queued": True})
    return True


async def handle_queue_update(session, data: dict[str, Any]) -> bool:
    import asyncio
    from backend.services.chat_api_service import (
        attachment_ids_from_records,
        cleanup_unreferenced_attachments,
    )

    command = "user_message.queue.update"
    previous_attachment_ids: set[str] = set()
    try:
        conversation_id = _queue_owner(session, data)
        message_id = data.get("message_id")
        if not isinstance(message_id, str) or not message_id:
            raise ValueError("message_id is required")
        with session.run_manager.attachment_guard():
            for row in session.run_manager.queued_user_message_snapshot(conversation_id):
                if row["message_id"] == message_id:
                    previous_attachment_ids.update(attachment_ids_from_records(row.get("attachments")))
            payload = _queue_payload(session, conversation_id, data)
            updated = session.run_manager.update_queued_user_message(conversation_id, message_id, payload)
        if updated is None:
            raise ValueError("Queued message is no longer available")
    except ValueError as exc:
        await emit_command_error(session, command, exc)
        return True
    dropped_attachment_ids = previous_attachment_ids - attachment_ids_from_records(payload.get("attachments"))
    if dropped_attachment_ids:
        await asyncio.to_thread(
            cleanup_unreferenced_attachments,
            session,
            conversation_id,
            dropped_attachment_ids,
        )
    await _publish_queue(session, conversation_id, updated_message_id=message_id)
    await session.emit_command_result(command, "", level="success", data={"conversation_id": conversation_id,
        "message_id": message_id, "queued": True})
    return True


async def handle_queue_reorder(session, data: dict[str, Any]) -> bool:
    command = "user_message.queue.reorder"
    try:
        conversation_id = _queue_owner(session, data)
        message_ids = data.get("message_ids")
        if not isinstance(message_ids, list) or any(not isinstance(value, str) for value in message_ids):
            raise ValueError("message_ids must be an array of strings")
        session.run_manager.reorder_queued_user_messages(conversation_id, message_ids)
    except ValueError as exc:
        await emit_command_error(session, command, exc)
        return True
    await _publish_queue(session, conversation_id)
    await session.emit_command_result(command, "", level="success", data={"conversation_id": conversation_id, "message_ids": message_ids})
    return True


async def handle_user_message_queue_cancel(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    conversation_id = str(
        data.get("conversation_id") or session.active_conversation_id or ""
    ).strip()
    message_id = str(data.get("message_id") or "").strip()
    if not conversation_id or not message_id:
        await emit_command_error(
            session,
            "user_message.queue.cancel",
            "conversation_id and message_id are required",
        )
        return True
    from backend.services.chat_api_service import (
        attachment_ids_from_records,
        cleanup_unreferenced_attachments,
    )

    preserve = data.get("preserve_attachments") is True
    removed = session.run_manager.remove_queued_user_message(conversation_id, message_id,
        user_message_id=str(data.get("user_message_id") or ""), preserve_attachments=preserve)
    if removed is not None:
        removed_attachment_ids = attachment_ids_from_records(removed.data.get("attachments"))
        if removed_attachment_ids and not preserve:
            await asyncio.to_thread(
                cleanup_unreferenced_attachments,
                session,
                conversation_id,
                removed_attachment_ids,
            )
        await session.send_event(
            AgentEvent.user_message_queue_updated(
                status="cancelled",
                conversation_id=conversation_id,
                message_id=message_id,
                user_message_id=str(removed.data.get("user_message_id") or ""),
                reason="user_cancelled",
            )
        )
        await session.emit_command_result(
            "user_message.queue.cancel",
            "Queued message cancelled.",
            data={"conversation_id": conversation_id, "message_id": message_id, "cancelled": True},
        )
    else:
        await session.emit_command_result(
            "user_message.queue.cancel",
            "Queued message is no longer available.",
            level="warning",
            data={"conversation_id": conversation_id, "message_id": message_id},
        )
    return True


async def handle_user_message_queue_steer(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    conversation_id = str(data.get("conversation_id") or "").strip()
    message_id = str(data.get("message_id") or "").strip()
    expected_turn_id = str(data.get("expected_turn_id") or "").strip()
    if not conversation_id or not message_id:
        await emit_command_error(session, "user_message.queue.steer", "conversation_id and message_id are required")
        return True
    rejection = session.run_manager.steer_target_rejection(conversation_id, expected_turn_id)
    if rejection is not None:
        reject_msg = (
            t_api("ws.steer.official_agent_unsupported", locale=session_locale(session))
            if rejection.get("reason") == "active_turn_not_steerable" and rejection.get("turn_kind") == "official_agent"
            else "The requested turn is not available for steering; the queued message was retained."
        )
        await emit_command_error(session, "user_message.queue.steer",
            reject_msg,
            data={**rejection, "message_id": message_id})
        return True
    if not session.run_manager.begin_queue_steering(conversation_id):
        await session.emit_command_result("user_message.queue.steer", "Another queued message is already being steered.",
            level="warning", data={"conversation_id": conversation_id, "message_id": message_id, "reason": "steer_in_progress"})
        return True
    accepted = False
    try:
        selected_command = next((command for command in session.run_manager.queued_user_messages(conversation_id)
            if str(command.data.get("assistant_message_id") or "").strip() == message_id), None)
        if selected_command is None:
            await session.emit_command_result("user_message.queue.steer", "Queued message is no longer available.",
                level="warning", data={"conversation_id": conversation_id, "message_id": message_id})
            return True
        stream_state = session._conversation_streams[conversation_id]
        from backend.async_cleanup import to_thread_cancel_safe
        from backend.ws.utils import find_steer_configuration_mismatch

        changed_setting = await to_thread_cancel_safe(
            find_steer_configuration_mismatch,
            session,
            conversation_id,
            selected_command.data,
            stream_state=stream_state,
        )
        if changed_setting:
            await emit_command_error(
                session,
                "user_message.queue.steer",
                "Steering cannot change the running turn's execution settings; the queued message was retained for the next turn.",
                data={
                    "conversation_id": conversation_id,
                    "message_id": message_id,
                    "expected_turn_id": expected_turn_id,
                    "active_turn_id": str(stream_state.get("turn_id") or ""),
                    "reason": "steer_configuration_mismatch",
                    "error_code": "steer_configuration_mismatch",
                    "field": changed_setting,
                    "admitted": False,
                    "queued": True,
                },
            )
            return True

        promoted_command = selected_command
        expected_queued_command: Any | None = None
        selected_data = selected_command.data
        passive_context = selected_data.get("passive_context")
        if isinstance(passive_context, dict) and passive_context.get("items"):
            await emit_command_error(
                session,
                "user_message.queue.steer",
                "App context must wait until the current turn finishes; the queued message was retained.",
                data={
                    "conversation_id": conversation_id,
                    "message_id": message_id,
                    "expected_turn_id": expected_turn_id,
                    "active_turn_id": str(stream_state.get("turn_id") or ""),
                    "reason": "app_context_requires_idle_turn",
                    "error_code": "app_context_requires_idle_turn",
                    "admitted": False,
                    "queued": True,
                },
            )
            return True

        has_app_fields = (
            selected_data.get("untrusted_app_message") is not None
            or bool(selected_data.get("mcp_app_model_context_attachments"))
            or "_app_turn_input" in selected_data
        )
        if has_app_fields:
            submitted_content = str(selected_data.get("_submitted_content", selected_data.get("content", "")))
            app_turn_input = selected_data.get("_app_turn_input")
            if app_turn_input is None:
                from backend.conversations.visualization_passive_context import (
                    build_untrusted_app_turn_input,
                    normalize_turn_context,
                )

                try:
                    turn_context = normalize_turn_context(selected_data)
                    app_turn_input = await to_thread_cancel_safe(
                        build_untrusted_app_turn_input,
                        turn_context,
                        prompt=submitted_content,
                    )
                except ValueError as exc:
                    await emit_command_error(
                        session,
                        "user_message.queue.steer",
                        str(exc),
                        data={
                            "conversation_id": conversation_id,
                            "message_id": message_id,
                            "expected_turn_id": expected_turn_id,
                            "active_turn_id": str(stream_state.get("turn_id") or ""),
                            "reason": "turn_context_rejected",
                            "error_code": "turn_context_rejected",
                            "admitted": False,
                            "queued": True,
                        },
                    )
                    return True
            if app_turn_input is not None and app_turn_input.get("responseItems"):
                await emit_command_error(
                    session,
                    "user_message.queue.steer",
                    "App context must wait until the current turn finishes; the queued message was retained.",
                    data={
                        "conversation_id": conversation_id,
                        "message_id": message_id,
                        "expected_turn_id": expected_turn_id,
                        "active_turn_id": str(stream_state.get("turn_id") or ""),
                        "reason": "app_context_requires_idle_turn",
                        "error_code": "app_context_requires_idle_turn",
                        "admitted": False,
                        "queued": True,
                    },
                )
                return True
            if app_turn_input is not None:
                promoted_command = replace(
                    selected_command,
                    data={
                        **selected_data,
                        "content": app_turn_input["input"]["text"],
                        "_submitted_content": submitted_content,
                        "display_content": selected_data.get("display_content", submitted_content),
                        "_app_turn_input": app_turn_input,
                    },
                )
                expected_queued_command = selected_command

        steered = session.run_manager.enqueue_turn_steer(
            conversation_id,
            promoted_command,
            expected_turn_id=expected_turn_id,
            target_message_id=str(stream_state["message_id"]),
            queued_message_id=message_id,
            **(
                {"expected_queued_command": expected_queued_command}
                if expected_queued_command is not None
                else {}
            ),
        )
        if steered is None:
            rejection = session.run_manager.steer_target_rejection(conversation_id, expected_turn_id)
            if rejection is None:
                still_queued = any(str(item.data.get("assistant_message_id") or "").strip() == message_id
                                   for item in session.run_manager.queued_user_messages(conversation_id))
                if still_queued:
                    await _publish_queue(session, conversation_id, updated_message_id=message_id)
                await emit_command_error(session, "user_message.queue.steer",
                    "The queued message changed or is no longer available; it was not steered.",
                    data={"conversation_id": conversation_id, "message_id": message_id,
                          "expected_turn_id": expected_turn_id, "reason": "queue_message_changed",
                          "error_code": "queue_message_changed", "admitted": False, "queued": still_queued})
                return True
            reject_msg = (
                t_api("ws.steer.official_agent_unsupported", locale=session_locale(session))
                if rejection.get("reason") == "active_turn_not_steerable" and rejection.get("turn_kind") == "official_agent"
                else "The requested turn is not available for steering; the queued message was retained."
            )
            await emit_command_error(session, "user_message.queue.steer",
                reject_msg,
                data={**rejection, "message_id": message_id})
            return True
        accepted = True
        session.run_manager.set_user_queue_paused(conversation_id, "")
        await session.send_event(AgentEvent.user_message_queue_updated(status="dequeued", conversation_id=conversation_id,
            message_id=steered.message_id or message_id, user_message_id=steered.user_message_id,
            reason="steered_current_turn", target_message_id=steered.target_message_id, turn_mode="steer"))
        await session._reject_pending_approvals(reason="user_steer",
            guidance="The user redirected the current task; this pending action was superseded.", conversation_id=conversation_id)
        for position, command in enumerate(session.run_manager.queued_user_messages(conversation_id), 1):
            await session.send_event(AgentEvent.user_message_queue_updated(status="queued", conversation_id=conversation_id,
                message_id=str(command.data.get("assistant_message_id") or ""), user_message_id=str(command.data.get("user_message_id") or ""),
                position=position, reason="queue_reordered", paused=False))
        await session.emit_command_result("user_message.queue.steer", "", level="success",
            data={"conversation_id": conversation_id, "message_id": message_id, "turn_id": expected_turn_id,
                  "expected_turn_id": expected_turn_id, "queued": True, "turn_mode": "steer"})
    finally:
        session.run_manager.finish_queue_steering(conversation_id)
        if accepted and session.running_agent_task_for(conversation_id) is None:
            session.schedule_next_queued_user_message(conversation_id)
    return True


async def handle_user_message_queue_start(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.agent.conversation_query_guard import conversation_query_guards

    conversation_id = str(data.get("conversation_id") or "").strip()
    message_id = str(data.get("message_id") or "").strip()
    if not conversation_id or not message_id:
        await emit_command_error(session, "user_message.queue.start", "conversation_id and message_id are required")
        return True
    manager = session.run_manager
    if (session.running_agent_task_for(conversation_id) is not None or manager.is_queue_dispatching(conversation_id)
            or manager.has_pending_lifecycle_cleanup(conversation_id) or conversation_query_guards().active_claim(conversation_id) is not None
            or conversation_query_guards().has_transition(conversation_id)
            or not manager.begin_queue_steering(conversation_id)):
        await emit_command_error(session, "user_message.queue.start", "The conversation already has an active or pending turn; the queued message was retained.",
            data={"conversation_id": conversation_id, "message_id": message_id, "reason": "queue_start_busy", "queued": False})
        return True
    try:
        queue = manager.promote_queued_user_message(conversation_id, message_id)
        if queue is None:
            await emit_command_error(session, "user_message.queue.start", "Queued message is no longer available.",
                data={"conversation_id": conversation_id, "message_id": message_id, "reason": "queue_message_unavailable"})
            return True
        manager.set_user_queue_paused(conversation_id, "")
    finally:
        manager.finish_queue_steering(conversation_id)
    # This synchronous boundary claims the existing durable dispatcher before
    # another command can start a turn. The normal admission owns actual start.
    session.schedule_next_queued_user_message(conversation_id)
    await session.emit_command_result("user_message.queue.start", "", level="success",
        data={"conversation_id": conversation_id, "message_id": message_id, "queued": True, "turn_mode": "follow_up"})
    return True


HANDLERS: dict[str, Any] = {
    "user_message.queue.cancel": handle_user_message_queue_cancel,
    "user_message.queue.steer": handle_user_message_queue_steer,
    "user_message.queue.start": handle_user_message_queue_start,
    "user_message.queue.update": handle_queue_update,
    "user_message.queue.add": handle_queue_add,
    "user_message.queue.reorder": handle_queue_reorder,
}
