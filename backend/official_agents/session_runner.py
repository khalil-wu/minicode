"""Run official agents under the existing conversation scheduler and approvals."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import UTC, datetime
import json
from pathlib import Path
import time
from typing import Any
import uuid

from backend.agent.execution_journal import execution_journal_owner, turn_input_consumption_id, turn_user_prompt_id
from backend.agent.final_tool_request import canonical_tool_request_digest
from backend.agent.message import AgentEvent
from backend.agent.runtime import default_runtime
from backend.agent.turn_state import AgentTurnState
from backend.async_cleanup import to_thread_cancel_safe
from backend.llm.errors import sanitize_llm_error_message
from backend.secret_redaction import redact_secrets
from backend.services.official_agents_service import get_official_agents_service
from backend.ws.utils import (
    build_conversation_summary,
    build_conversation_summary_updated_payload,
)
from .runtime import run_official_turn
from .session_store import OfficialSessionStore
from .transport import AgentProtocolError


def _normalize_user_input_questions(raw_questions: Any) -> list[dict[str, Any]]:
    """Normalize provider user-input prompts to the WebSocket control_request schema."""
    if not isinstance(raw_questions, (list, tuple)):
        return []
    normalized: list[dict[str, Any]] = []
    for raw_item in raw_questions:
        if not isinstance(raw_item, dict):
            continue
        question_text = str(raw_item.get("question") or "").strip()
        if not question_text:
            continue
        question_id = str(raw_item.get("id") or f"q_{len(normalized) + 1}").strip() or f"q_{len(normalized) + 1}"
        entry: dict[str, Any] = {
            "id": question_id,
            "header": str(raw_item.get("header") or ""),
            "question": question_text,
        }
        if "multiSelect" in raw_item or "multiple" in raw_item:
            entry["multiSelect"] = bool(
                raw_item["multiSelect"] if "multiSelect" in raw_item else raw_item["multiple"]
            )
        if "allowCustomAnswer" in raw_item:
            entry["allowCustomAnswer"] = bool(raw_item["allowCustomAnswer"])
        if "isOther" in raw_item or "allowCustomAnswer" in raw_item:
            entry["isOther"] = bool(
                raw_item["isOther"] if "isOther" in raw_item else raw_item["allowCustomAnswer"]
            )
        if "isSecret" in raw_item:
            entry["isSecret"] = bool(raw_item["isSecret"])
        if isinstance(raw_item.get("options"), (list, tuple)):
            clean_options = []
            for option in raw_item["options"]:
                if not isinstance(option, dict):
                    continue
                label = str(option.get("label") or "").strip()
                if not label:
                    continue
                clean_options.append({
                    "label": label,
                    "description": str(option.get("description") or ""),
                })
            if clean_options:
                entry["options"] = clean_options
        normalized.append(entry)
    return normalized


async def run_official_conversation(host, *, conversation_id, binding, prompt, metadata, run_context, cancel_event, attachments=None):
    from backend.ws.agent_runner import _project_agent_message_event

    repo = host.conversation_repo
    service = get_official_agents_service()
    store = OfficialSessionStore(repo)
    conversation = await to_thread_cancel_safe(repo.get_conversation, conversation_id)
    if conversation is None:
        raise ValueError("Conversation no longer exists")
    prepared = run_context.start_request.turn_settings if run_context.start_request else None
    if prepared:
        conversation = prepared.preview(conversation)
    cwd = conversation.execution_cwd or conversation.worktree_path or conversation.workspace_root
    if not cwd or cwd.startswith("file:") or not Path(cwd).is_dir():
        raise ValueError("Official coding agents require an available local workspace")
    # Generic ACP agents without loadSession can receive an explicit context
    # handoff when reconnected. No hidden LLM adapter is involved.
    rewind = metadata.get("_retry_projection")
    previous_messages = rewind["transcript"] if rewind is not None else conversation.transcript
    prior_messages = [{"role": m.get("role"), "content": m.get("content", ""),
                        **({"tool_calls": m["tool_calls"]} if m.get("tool_calls") else {})}
                       for m in previous_messages if m.get("role") in {"user", "assistant"}]
    native_session_id = binding.get("native_session_id", "")
    if rewind is not None or not previous_messages:
        native_session_id = ""
    native_prompt = prompt
    needs_handoff = not native_session_id and bool(prior_messages)
    if needs_handoff:
        history = json.dumps(prior_messages, ensure_ascii=False)
        if len(history) > 400000:
            raise ValueError("Conversation is too large to restart this official agent; start a new conversation")
        native_prompt = "Continue this conversation in the current workspace. Quoted prior conversation:\n" + history + "\n\nCurrent user message:\n" + prompt
    if attachments:
        # Native media formats differ across agents. Refuse rather than discard
        # attachments while reporting a successful text-only turn.
        raise ValueError("Official agent attachments are not yet available; reference files in the workspace instead.")
    if cancel_event is not None and cancel_event.is_set():
        raise asyncio.CancelledError
    spec = await service.turn_launch_spec(binding, cwd)
    if cancel_event is not None and cancel_event.is_set():
        raise asyncio.CancelledError
    spec["permission_mode"] = conversation.permission_mode
    spec["history"] = prior_messages
    if binding.get("reasoning_effort") is not None:
        from .reasoning import validate_reasoning_effort
        connection = service.get_connection(binding["connection_id"])["connection"]
        effort = binding["reasoning_effort"]
        if connection.get("models") or connection.get("provider") != "antigravity":
            spec["reasoning_effort"] = validate_reasoning_effort(connection.get("models", []),
                binding.get("model", ""), effort)
        elif isinstance(effort, str) and effort.strip():
            # First turn right after restart before async background refresh finishes:
            # defer thought_level validation to acp_runtime against live session configOptions.
            spec["reasoning_effort"] = effort
        else:
            raise ValueError("Reasoning effort is not available for this official agent model; refresh its model list")
    state = AgentTurnState(now_ms=lambda: int(time.time() * 1000))
    runtime = default_runtime()
    record = runtime.start_run(conversation_id=conversation_id, session_id=host.session_id,
        task_id=str(metadata.get("_run_task_id") or ""), run_id=str(metadata.get("run_id") or "") or None)
    run_context.agent_runtime = runtime
    run_context.turn_kind = "official_agent"
    metadata["run_id"] = record.run_id
    metadata["conversation_id"] = conversation_id
    store_id = await to_thread_cancel_safe(repo.store_instance_id)
    journal = runtime.execution_journal(execution_journal_owner("conversation", store_id, conversation_id))
    run_context.execution_journal = journal
    assistant_id = metadata.get("assistant_message_id") or f"assistant_{uuid.uuid4().hex}"
    user_id = metadata.get("user_message_id") or f"user_{uuid.uuid4().hex}"
    timestamp = datetime.now(UTC).isoformat()
    started = time.monotonic()
    last_persist = 0.0
    sequence = 0
    status, reason, admitted = "failed", "official_agent_start_failed", False
    driver_task = watcher = None
    unregister = lambda: None
    error = ""
    terminal_delivery = False
    open_messages = {}
    completion = None
    final_conversation = None
    admitted_snapshot = None
    latest_turn_diff: dict[str, Any] | None = None
    new_summary: str | None = None

    def assistant_message(terminal="partial"):
        snapshot = state.finalize(terminal_status=terminal)
        msg = {"id": assistant_id, "turn_id": record.run_id, "role": "assistant", "timestamp": timestamp,
               "content": snapshot.content, "blocks": snapshot.blocks, "tool_calls": snapshot.tool_calls,
               "usage": snapshot.usage, "terminal_status": terminal, "termination_reason": reason if terminal != "partial" else "run_in_progress",
               "duration_ms": int((time.monotonic() - started) * 1000),
               **({"failure_message": snapshot.run_failed_message, "failure_recoverable": True} if snapshot.run_failed_message else {})}
        if latest_turn_diff is not None:
            msg["metadata"] = {"turn_diff": dict(latest_turn_diff)}
        return msg

    async def persist(terminal="partial"):
        nonlocal last_persist
        async with host._conversation_projection_lock(conversation_id):
            await to_thread_cancel_safe(repo.upsert_transcript_message, conversation_id, assistant_message(terminal))
        last_persist = time.monotonic()

    async def emit(event):
        nonlocal sequence, latest_turn_diff
        if event.type == "agent_message.delta" and not event.data.get("delta"):
            return
        if event.type in {"thinking", "thinking_delta"} and event.data.get("lifecycle", "delta") == "delta" and not event.data.get("content"):
            return
        if event.type == "tool_output_delta" and (not event.data.get("id") or not event.data.get("output")):
            return
        if event.type == "tool_call" and not isinstance(event.data.get("args"), dict):
            event.data["args"] = {}
        sequence += 1
        task_id = str(metadata.get("_run_task_id") or "").strip()
        event.data.update(conversation_id=conversation_id, message_id=assistant_id, turn_id=record.run_id)
        if task_id:
            event.data["task_id"] = task_id
        elif not str(event.data.get("task_id") or "").strip():
            event.data.pop("task_id", None)
        if event.type in {"turn.plan.updated", "turn.diff.updated"}:
            event.data["thread_id"] = conversation_id
        if event.type == "turn.diff.updated":
            diff_value = event.data.get("diff")
            if isinstance(diff_value, str) or diff_value is None:
                diff_meta: dict[str, Any] = {
                    "thread_id": conversation_id,
                    "conversation_id": conversation_id,
                    "message_id": assistant_id,
                    "turn_id": record.run_id,
                    "diff": diff_value,
                    "truncated": False,
                }
                revision_value = event.data.get("revision")
                if isinstance(revision_value, int) and not isinstance(revision_value, bool) and revision_value >= 0:
                    diff_meta["revision"] = revision_value
                latest_turn_diff = diff_meta
        if event.type == "agent_message.delta":
            key = event.data.get("item_id", "agent-message")
            open_messages[key] = open_messages.get(key, "") + event.data.get("delta", "")
        elif event.type == "item.completed":
            open_messages.pop(event.data.get("item", {}).get("id"), None)
        _project_agent_message_event(state, event.type, event.data)
        if event.type == "tool_call":
            state.record_tool_call(event.data)
        elif event.type == "tool_result":
            state.record_tool_result(event.data)
        elif event.type == "tool_output_delta":
            state.record_tool_output_delta(event.data)
        elif event.type in {"thinking", "thinking_delta"}:
            thinking_text = str(event.data.get("content") or "")
            if thinking_text:
                thinking_meta = {
                    key: event.data[key]
                    for key in ("source", "visibility", "phase", "provider_reasoning_type", "item_id", "content_index")
                    if key in event.data and event.data[key] not in (None, "")
                }
                thinking_meta.setdefault("source", "model")
                state.append_thinking(thinking_text, thinking_meta)
        elif event.type == "agent.item":
            state.record_process_item(event.data)
        elif event.type == "agent.progress":
            state.record_progress(event.data)
        elif event.type == "done":
            state.record_done(event.data)
        elif event.type == "error":
            state.record_error(event.data)
        should_persist_immediately = event.type in {
            "item.completed", "tool_call", "tool_result", "error", "approval_request", "request_user_input", "turn.diff.updated",
        } or (event.type == "agent.progress" and event.data.get("provider_state") == "reconnecting")
        if admitted and not terminal_delivery and should_persist_immediately:
            await persist()
        elif admitted and not terminal_delivery and time.monotonic() - last_persist > 0.75:
            await persist()
        await host.send_event(event)

    async def approve(tool_name, args):
        request_id = "official_" + uuid.uuid4().hex
        if tool_name == "request_user_input":
            questions = _normalize_user_input_questions((args or {}).get("questions", []))
            if not questions:
                return {"action": "reject", "answers": {}}
            event = AgentEvent("request_user_input", {"tool_call_id": request_id,
                "questions": questions, "isBlocking": True})
        elif conversation.permission_mode == "bypass":
            return {"action": "approve"}
        elif conversation.permission_mode == "plan":
            return {"action": "reject", "guidance": "Plan mode allows no changes or commands."}
        else:
            # A remembered tool decision belongs to this account and binding,
            # not to equal arguments from a replacement connection.
            digest = canonical_tool_request_digest(tool_name, {
                "store_id": store_id, "conversation_id": conversation_id,
                "provider": binding["provider"], "connection_id": binding["connection_id"],
                "scope": approval_scope, "input": args,
            })
            event = AgentEvent.approval_request(request_id, tool_name, args,
                source_agent=binding["provider"], request_digest=digest)
        try:
            await emit(event)
            return await host.approval_handler(request_id)
        except asyncio.CancelledError:
            # Native resolution can race control publication before the existing
            # approval_handler has acquired its waiter. Retire that same receipt.
            try:
                await host.emit_approval_cancelled_once(
                    [request_id], reason="approval_wait_cancelled", conversation_id=conversation_id)
            finally:
                host.turn_wait_state.remove_waiter(request_id)
                host.turn_wait_state.pending_approval_payloads.pop(request_id, None)
                host.turn_wait_state.pending_approval_responses.pop(request_id, None)
                host.approval_diff_cache.pop(request_id, None)
                multi_window = host.__dict__.get("_multi_window_control_requests")
                if isinstance(multi_window, set):
                    multi_window.discard(request_id)
            raise

    pending_handoff_id = None

    async def save_session(native_id):
        nonlocal pending_handoff_id
        # thread/start and session/new only create empty sessions. Publishing
        # that ID before the history-bearing prompt succeeds would skip the
        # retained transcript on the next turn after a rejection or restart.
        # Ordinary first turns still persist immediately for in-flight recovery.
        if needs_handoff and native_id and binding["provider"] in {"codex", "antigravity"}:
            pending_handoff_id = native_id
            return
        await to_thread_cancel_safe(store.update, conversation_id, native_session_id=native_id)

    async def stop():
        if driver_task and not driver_task.done():
            driver_task.cancel()
            await asyncio.gather(driver_task, return_exceptions=True)

    try:
        user = {
            "id": user_id,
            "role": "user",
            "content": prompt,
            "timestamp": timestamp,
            **({"display_content": metadata["display_content"]} if isinstance(metadata.get("display_content"), str) else {}),
            **({"user_message_format": metadata["user_message_format"]} if metadata.get("user_message_format") in {"plain", "markdown"} else {}),
        }
        async with host._conversation_projection_lock(conversation_id):
            latest = await to_thread_cancel_safe(repo.get_conversation, conversation_id)
            if latest is None:
                raise ValueError("Conversation disappeared before admission")
            admitted_snapshot = deepcopy(rewind["context_snapshot"] if rewind is not None else latest.context_snapshot)
            history = list(admitted_snapshot.get("history") or [])
            history_start = len(history)
            history.append({"role": "user", "content": prompt, "is_user_input": True})
            admitted_snapshot["history"] = history
            admissions = dict(admitted_snapshot.get("turn_admissions") or {})
            admissions[user_id] = {"history_start": history_start, "history_end": len(history),
                "run_id": record.run_id, "assistant_message_id": assistant_id,
                "client_command_id": metadata.get("client_command_id", ""),
                "client_queue_key": metadata.get("_client_queue_key", "")}
            admitted_snapshot["turn_admissions"] = admissions
            await to_thread_cancel_safe(repo.commit_turn_admission, conversation_id, user_message=user,
                context_snapshot=admitted_snapshot, expected_revision=latest.revision,
                rewind_projection=rewind,
                **(prepared.admission_arguments() if prepared else {}))
        admitted = metadata["_turn_admitted"] = True
        journal_data = {"conversation_id": conversation_id, "user_message_id": user_id,
            "assistant_message_id": assistant_id, "client_command_id": metadata.get("client_command_id", ""),
            "client_queue_key": metadata.get("_client_queue_key", ""), "run_id": record.run_id}
        await to_thread_cancel_safe(journal.append_once_many, [
            ("user_prompt", {**journal_data, "content": prompt, "provider_content": prompt, "user_message": user},
             turn_user_prompt_id(store_id, conversation_id, user_id)),
            ("system", {**journal_data, "lifecycle": "turn_input_consumed"},
             turn_input_consumption_id(user_id, str(metadata.get("client_command_id") or ""))),
        ])
        await emit(AgentEvent.agent_run_started(record))
        run_context.publish_turn_started(record.run_id)
        for event_type in ("item.started", "item.completed"):
            await emit(AgentEvent(event_type, {"item": {"id": user_id, "type": "user_message", "message": user}}))
        client_command_id = str(metadata.get("client_command_id") or "").strip()
        command_result_data: dict[str, Any] = {
            "command": "user_message",
            "level": "success",
            "message": "",
            "data": {
                "admitted": True, "conversation_id": conversation_id, "user_message_id": user_id,
                "assistant_message_id": assistant_id, "run_id": record.run_id,
                **({"official_account_verified": True} if spec.pop("verified_on_use", False) else {}),
                **({"retry_from_message_id": metadata["retry_from_message_id"]} if metadata.get("retry_from_message_id") else {}),
            },
        }
        if client_command_id:
            command_result_data["client_command_id"] = client_command_id
        await emit(AgentEvent("command.result", command_result_data))
        future = metadata.get("_turn_admission_future")
        if isinstance(future, asyncio.Future) and not future.done():
            future.set_result(None)
        if prepared:
            await host._publish_admitted_turn_settings(conversation_id, prepared)
        if host.ws_manager is not None:
            await host.ws_manager.publish_turn_input_admission(host, conversation_id)
        await emit(AgentEvent.session_state_changed(state="working", conversation_id=conversation_id, reason="official_agent_started"))
        if not native_session_id:
            await save_session("")
        # Registration checks the latest connection state. Keep it adjacent to
        # task creation so logout/disable cannot miss a not-yet-started driver.
        unregister = service.register_session(binding["connection_id"], stop, catalog_owner=spec.get("catalog_owner"))
        approval_scope = service.session_approval_scope(binding["connection_id"])
        driver_task = asyncio.create_task(run_official_turn(spec, prompt=native_prompt, model=binding.get("model", ""),
            session_id=native_session_id, emit=emit, approve=approve, save_session=save_session))
        if cancel_event is not None:
            async def watch_cancel():
                await cancel_event.wait()
                await stop()
            watcher = asyncio.create_task(watch_cancel())
        result = await driver_task
        status = result.get("status", "completed")
        if status == "completed" and pending_handoff_id:
            await to_thread_cancel_safe(store.update, conversation_id, native_session_id=pending_handoff_id)
        reason = result.get("reason") or status
        if result.get("usage"):
            state.record_done({"usage": result["usage"]})
        if status == "failed":
            error = sanitize_llm_error_message(str(result.get("reason") or "")) or "Official agent turn failed"
            await emit(AgentEvent.error(error, recoverable=True, error_type="official_agent"))
    except asyncio.CancelledError:
        status, reason = "cancelled", "user_cancelled"
        await stop()
    except Exception as exc:
        status, reason = "failed", "official_agent_error"
        if isinstance(exc, AgentProtocolError) and str(exc).strip():
            error = redact_secrets(str(exc).strip())[:500]
        else:
            error = sanitize_llm_error_message(str(exc)) or exc.__class__.__name__ or "Official agent error"
        await emit(AgentEvent.error(error, recoverable=True, error_type="official_agent"))
    finally:
        unregister()
        if watcher is not None:
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)
        await stop()
        terminal_delivery = True
        for item_id, text in list(open_messages.items()):
            await emit(AgentEvent.agent_message_completed(text, item_id=item_id, source="partial", status="partial"))
        if admitted:
            from backend.services.turn_notifications import completion_notification
            message = assistant_message(status)
            queued = host.run_manager.queued_user_message_snapshot(conversation_id)
            completion = completion_notification(status=status, last_agent_message=message["content"],
                thread_source=conversation.thread_source,
                has_pending_continuation=status != "cancelled" and bool(queued) and not queued[0]["paused"])
            message.setdefault("metadata", {})["completion_notification"] = completion
            if latest_turn_diff is not None:
                message["metadata"]["turn_diff"] = dict(latest_turn_diff)
            message["completed_at"] = int(time.time() * 1000)
            if message["content"]:
                new_summary = build_conversation_summary(
                    user_message=prompt,
                    attachments=[],
                    assistant_content=message["content"],
                    compaction_summary=conversation.compaction_summary or "",
                )
            from backend.conversations.context_delta import context_snapshot_delta
            completed_snapshot = {**admitted_snapshot, "history": [*admitted_snapshot["history"],
                {"role": "assistant", "content": message["content"]}]}
            async with host._conversation_projection_lock(conversation_id):
                final_conversation = await to_thread_cancel_safe(repo.commit_turn_projection,
                    conversation_id, assistant_message=message,
                    summary=new_summary,
                    context_delta=context_snapshot_delta(admitted_snapshot, completed_snapshot),
                    source_user_message_ids=[user_id], source_run_id=record.run_id, return_record=False)
            if (
                final_conversation is not None
                and conversation_id == getattr(host, "active_conversation_id", None)
                and callable(getattr(host, "load_active_conversation_snapshot", None))
            ):
                hydration_generation = getattr(getattr(host, "conversation_runtime", None), "_hydration_generation", None)
                committed_context = await asyncio.to_thread(repo.get_projection_context, conversation_id)
                current_generation = getattr(getattr(host, "conversation_runtime", None), "_hydration_generation", None)
                if committed_context is not None and hydration_generation == current_generation:
                    committed_revision, committed_snapshot = committed_context
                    host.load_active_conversation_snapshot(
                        conversation_id,
                        committed_snapshot,
                        snapshot_revision=committed_revision,
                    )
        terminal = await to_thread_cancel_safe(runtime.commit_terminal, record.run_id, status,
            terminal_reason=reason, error=error)
        await to_thread_cancel_safe(journal.append_terminal, status=status, reason=reason,
            extra={"run_id": record.run_id, "conversation_id": conversation_id, "message_id": assistant_id})
        await emit(AgentEvent.agent_run_completed(terminal))
        usage = state.finalize(terminal_status=status).usage
        done = AgentEvent.done(status=status, reason=reason, duration_ms=int((time.monotonic() - started) * 1000),
            **{k: v for k, v in usage.items() if k in {"input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "reasoning_output_tokens"}})
        if completion is not None:
            done.data["completion_notification"] = completion
        await emit(done)
        await emit(AgentEvent.session_state_changed(state="idle", conversation_id=conversation_id, reason=reason))
        host.run_manager.mark_terminal_status(conversation_id, status)
        host.run_manager.mark_delivery_complete(conversation_id, str(metadata.get("_run_task_id") or ""))
        run_context.publish_turn_terminal({"status": status, "reason": reason, "turn_id": record.run_id})
        if final_conversation is not None:
            from backend.ws.conversation_activity import live_sessions
            summary = build_conversation_summary_updated_payload(
                final_conversation,
                conversation_id=conversation_id,
                fallback_title=conversation.title or "New chat",
                summary_override=new_summary if new_summary is not None else None,
            )
            receipt = (
                {
                    "type": "thread/readState/changed",
                    "conversation_id": conversation_id,
                    "threadId": conversation_id,
                    "readState": final_conversation.read_state,
                    "revision": final_conversation.revision,
                }
                if final_conversation.read_state
                else None
            )
            for peer in live_sessions(host):
                if peer.is_connected:
                    await peer.send_payload(summary, log_context="conversation.summary.updated")
                    if receipt is not None:
                        await peer.send_payload(receipt, log_context="thread/readState/changed")
