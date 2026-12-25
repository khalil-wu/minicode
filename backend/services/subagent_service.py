from __future__ import annotations

from typing import Any

from backend.agent.message import AgentEvent
from backend.agent.public_projection import (
    project_public_subagent_result,
    project_public_subagent_run,
    public_text,
)
from backend.agent.turn_state import append_thinking_block, materialize_content_block
from backend.conversations.public_projection import project_public_tool_call, project_public_transcript_message, merge_delegation_facts


def _attach_conversation(event: AgentEvent, conversation_id: str) -> AgentEvent:
    clean_conversation_id = str(conversation_id or "").strip()
    if clean_conversation_id:
        event.data["conversation_id"] = clean_conversation_id
    return event


def build_subagent_cancelling_event(subagent_id: str, *, conversation_id: str = "") -> AgentEvent:
    event = AgentEvent.subagent_progress(
        subagent_id=subagent_id,
        detail="cancelling",
        activity_kind="lifecycle",
        activity_summary="正在停止子任务",
        user_visible=True,
    )
    event.data["cancel_requested"] = True
    return _attach_conversation(event, conversation_id)


def build_subagent_status_event(
    subagent_id: str,
    snapshot: dict[str, Any],
    *,
    conversation_id: str = "",
) -> AgentEvent:
    public_snapshot = project_public_subagent_run(snapshot)
    status = str(public_snapshot.get("status") or snapshot.get("status") or "running")
    raw_result = snapshot.get("result")
    result = (
        project_public_subagent_result(raw_result)
        if isinstance(raw_result, dict)
        else None
    )
    result_error = ""
    if isinstance(result, dict):
        result_error = str(result.get("error") or "").strip()

    if status in {"pending", "running", "blocked"}:
        event = AgentEvent.subagent_progress(
            subagent_id=subagent_id,
            iteration=int(snapshot.get("iteration") or 0),
            max_iterations=int(snapshot.get("max_iterations") or 0),
            tool_name=str(snapshot.get("current_tool") or ""),
            detail=str(snapshot.get("detail") or status),
            activity_kind="status",
            activity_summary=str(
                snapshot.get("current_activity")
                or snapshot.get("detail")
                or ("等待子任务启动" if status == "pending" else "子任务正在等待" if status == "blocked" else "正在执行子任务")
            ),
            user_visible=True,
        )
        # A status refresh is an observation, not a lifecycle transition.  In
        # particular, pending/blocked must never be represented as
        # `subagent.done`, because the renderer intentionally makes terminal
        # rows sticky to reject stale progress events.
        event.data["status"] = status
        event.data["tool_name"] = str(snapshot.get("current_tool") or "")
        event.data["snapshot"] = public_snapshot
    else:
        termination_reason = str(
            snapshot.get("termination_reason")
            or snapshot.get("reason")
            or ("success" if status == "completed" else status)
        )
        event = AgentEvent.subagent_done(
            subagent_id=subagent_id,
            summary=str(snapshot.get("summary") or ""),
            error=result_error,
            duration_ms=int(snapshot.get("duration_ms") or 0) or None,
            iterations=int(snapshot.get("iterations") or 0),
            tool_call_count=int(snapshot.get("tool_call_count") or snapshot.get("tool_count") or 0),
            timed_out=bool(snapshot.get("timed_out")),
            status=status,
            termination_reason=termination_reason,
            initiator=str(snapshot.get("initiator") or "runtime"),
        )
        event.data["snapshot"] = public_snapshot
        event.data["result"] = result if isinstance(result, dict) else None
    event.data.update({key: public_snapshot[key] for key in ("model", "provider", "reasoning_effort") if key in public_snapshot})
    return _attach_conversation(event, conversation_id)


def seed_subagent_projection_state(events: list[dict[str, Any]], stream_state: dict[str, dict[str, str]]) -> None:
    """Populate cumulative raw/public text buffers from prior journal events."""
    raw_by_item = stream_state.setdefault("raw", {})
    public_by_item = stream_state.setdefault("public", {})
    raw_by_item.clear()
    public_by_item.clear()
    for event in events:
        if not isinstance(event, dict):
            continue
        event_type = str(event.get("event_type") or "")
        payload = event.get("payload")
        if not isinstance(payload, dict):
            continue
        if event_type == "system" and payload.get("lifecycle") == "turn_started":
            raw_by_item.clear()
            public_by_item.clear()
            continue
        if event_type == "progress" and payload.get("kind") == "assistant_message":
            item_id = str(payload.get("item_id") or event.get("event_id") or "").strip()
            if not item_id:
                continue
            if "content_delta" in payload:
                prev_raw = raw_by_item.get(item_id, "")
                offset = payload.get("content_offset")
                delta = str(payload.get("content_delta") or "")
                next_raw = prev_raw + delta if isinstance(offset, int) and offset == len(prev_raw) else delta
            elif "content" in payload:
                next_raw = str(payload.get("content") or "")
            else:
                continue
            raw_by_item[item_id] = next_raw
            public_by_item[item_id] = public_text(next_raw, max_chars=262_144)


def project_subagent_transcript_events(
    events: list[dict[str, Any]],
    *,
    stream_state: dict[str, dict[str, str]] | None = None,
) -> list[dict[str, Any]]:
    """Publish only transcript facts, using the same public tool/text boundary."""
    projected: list[dict[str, Any]] = []
    state = stream_state if stream_state is not None else {}
    raw_by_item = state.setdefault("raw", {})
    public_by_item = state.setdefault("public", {})

    for index, event in enumerate(events):
        if not isinstance(event, dict):
            continue
        event_type = str(event.get("event_type") or "").strip()
        payload = event.get("payload")
        if not isinstance(payload, dict):
            continue
        event_id = str(event.get("event_id") or f"subagent-event-{index}")
        seq = event.get("seq", index + 1)
        timestamp = event.get("ts_ms", 0)
        public_payload: dict[str, Any]
        if event_type == "user_prompt":
            public_payload = {"content": public_text(payload.get("content") or payload.get("prompt"), max_chars=262_144),
                              "run_id": str(payload.get("run_id") or ""), "turn_id": str(payload.get("turn_id") or payload.get("run_id") or "")}
        elif event_type == "tool_use":
            call = payload.get("tool_call")
            if not isinstance(call, dict):
                continue
            public_payload = {"tool_call": project_public_tool_call({**call,
                "args": call.get("arguments", call.get("args", {})),
                "status": call.get("status") or "running", "started_at": timestamp})}
        elif event_type == "tool_result":
            call_id = str(payload.get("tool_call_id") or payload.get("call_id") or "").strip()
            tool_name = str(payload.get("tool_name") or payload.get("name") or "").strip()
            if not call_id:
                continue
            status = str(payload.get("status") or "failed")
            if status == "completed":
                status = "success"
            output = public_text(payload.get("content") or payload.get("output"), max_chars=60_000)
            record = project_public_tool_call({**payload, "id": call_id,
                "name": tool_name, "status": status,
                "summary": output, "output_preview": output,
                "finished_at": payload.get("finished_at", timestamp)})
            record.pop("args", None)
            public_payload = {"tool_call_id": call_id, "record": record}
        elif event_type == "progress" and payload.get("kind") == "reasoning_summary":
            public_payload = {key: payload[key] for key in ("kind", "source", "visibility", "phase", "provider_reasoning_type", "item_id", "content_index") if key in payload}
            public_payload["content"] = public_text(payload.get("content"), max_chars=262_144)
        elif event_type == "progress" and payload.get("kind") == "assistant_message":
            public_payload = {key: payload[key] for key in ("kind", "item_id", "source", "status") if key in payload}
            item_id = str(payload.get("item_id") or event_id).strip()
            if "content_delta" in payload:
                raw_delta = str(payload.get("content_delta") or "")
                raw_offset = payload.get("content_offset")
                prev_raw = raw_by_item.get(item_id, "")
                if isinstance(raw_offset, int) and raw_offset == len(prev_raw):
                    next_raw = prev_raw + raw_delta
                    prev_public = public_by_item.get(item_id, "")
                    next_public = public_text(next_raw, max_chars=262_144)
                    raw_by_item[item_id] = next_raw
                    public_by_item[item_id] = next_public
                    if next_public.startswith(prev_public):
                        public_payload["content_offset"] = len(prev_public)
                        public_payload["content_delta"] = next_public[len(prev_public):]
                    else:
                        # Cross-chunk secret redaction rewrote prior text; emit full
                        # sanitized replacement without content_delta so the client
                        # replaces the block instead of failing offset continuity.
                        public_payload["content"] = next_public
                else:
                    if raw_offset is not None:
                        public_payload["content_offset"] = raw_offset
                    public_payload["content_delta"] = public_text(raw_delta, max_chars=262_144)
            elif "content" in payload:
                raw_content = str(payload.get("content") or "")
                next_public = public_text(raw_content, max_chars=262_144)
                raw_by_item[item_id] = raw_content
                public_by_item[item_id] = next_public
                public_payload["content"] = next_public
        elif event_type == "assistant":
            public_payload = {"content": public_text(payload.get("content") or payload.get("text"), max_chars=262_144),
                              "source": str(payload.get("answer_source") or payload.get("source") or "retained"),
                              "status": "completed",
                              **({"item_id": payload["item_id"]} if payload.get("item_id") else {}),
                              **({"message_only": True} if payload.get("message_only") else {})}
        elif event_type == "system" and payload.get("lifecycle") == "turn_started":
            raw_by_item.clear()
            public_by_item.clear()
            public_payload = {"lifecycle": "turn_started", "turn_id": str(payload.get("turn_id") or payload.get("run_id") or "")}
        elif event_type == "system" and payload.get("lifecycle") == "context_compaction_item":
            item = payload.get("item")
            if not isinstance(item, dict):
                continue
            public_payload = {"lifecycle": "context_compaction_item", "item": dict(item),
                              "event_type": str(payload.get("event_type") or ""), "transcript_only": True}
        elif event_type == "system" and payload.get("transcript_only"):
            public_payload = {key: payload[key] for key in ("kind", "item_id", "source", "status", "visibility") if key in payload}
            public_payload.update(transcript_only=True, content=public_text(payload.get("content"), max_chars=262_144))
        elif event_type == "system" and payload.get("lifecycle") == "provider_progress":
            if (payload.get("visibility") not in {"timeline", "compact"}
                    or payload.get("provider_state") not in {"reconnecting", "failed"}
                    or not payload.get("error_message")):
                continue
            public_payload = {key: payload[key] for key in ("lifecycle", "visibility", "operation_id", "provider_span_id", "provider_state", "retry_attempt", "max_retries", "retry_after_ms", "status_code", "provider_error_code") if key in payload}
            for key in ("message", "summary", "detail", "error_message"):
                if key in payload:
                    public_payload[key] = public_text(payload[key], max_chars=12_000)
        elif event_type == "system" and payload.get("lifecycle") == "error":
            public_payload = {"lifecycle": "error", "message": public_text(payload.get("message"), max_chars=12_000)}
        elif event_type == "system" and payload.get("lifecycle") == "turn_diff_updated":
            message = project_public_transcript_message({"id": event_id, "role": "assistant", "content": "", "metadata": {"turn_diff": payload}})
            projected_diff = (message.get("metadata") or {}).get("turn_diff")
            if not isinstance(projected_diff, dict):
                continue
            thread_id = str(payload.get("thread_id") or projected_diff.get("conversation_id") or "")
            public_payload = {"lifecycle": "turn_diff_updated", **projected_diff}
            if thread_id:
                public_payload.setdefault("thread_id", thread_id)
                public_payload.setdefault("conversation_id", thread_id)
        elif event_type == "system" and payload.get("lifecycle") == "subagent_delegation_updated":
            parent_message_id = payload.get("parent_message_id")
            parent_tool_call_id = payload.get("parent_tool_call_id")
            delegation = payload.get("delegation")
            if not parent_message_id or not parent_tool_call_id or not isinstance(delegation, dict):
                continue
            projected_delegations = project_public_tool_call({"delegations": [delegation]}).get("delegations") or []
            if not projected_delegations:
                continue
            public_payload = {"lifecycle": "subagent_delegation_updated", "parent_message_id": parent_message_id,
                "parent_tool_call_id": parent_tool_call_id,
                "delegation": projected_delegations[0]}
        else:
            continue
        projected.append({"event_id": event_id, "seq": seq, "ts_ms": timestamp,
                          "event_type": event_type, "payload": public_payload})
    return projected


def build_subagent_transcript_messages(
    transcript: dict[str, Any],
) -> list[dict[str, Any]]:
    """Project a durable child journal into the ordinary chat transcript schema.

    MiniCode replays a selected parent-owned child thread through the same chat
    renderer as the primary thread.  MiniCode's execution journal is the
    canonical child-thread history, so this projection deliberately returns
    normal transcript messages instead of inventing a second detail-card
    protocol.
    """

    raw_events = transcript.get("events")
    if not isinstance(raw_events, list):
        return []

    def _timestamp(event: dict[str, Any]) -> int:
        try:
            return int(event.get("ts_ms") or 0)
        except (TypeError, ValueError):
            return 0

    # A child journal is an event stream, while the chat surface consumes one
    # user/assistant pair per run.  Keeping that boundary here is what makes a
    # child replay use the exact same turn reducer as the primary conversation;
    # emitting one assistant message per tool call creates fake turns and loses
    # the run's terminal timing.
    messages: list[dict[str, Any]] = []
    current_user: dict[str, Any] | None = None
    current_assistant: dict[str, Any] | None = None
    tool_records: dict[str, dict[str, Any]] = {}
    previous_tools: dict[str, tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]] = {}
    cell_uses: dict[str, dict[str, Any]] = {}
    run_started_at = 0
    current_turn_id = ""
    final_text: str = ""
    final_source: str = "retained"
    final_item_id = ""
    final_status = "completed"
    final_message_text = ""
    terminal_event: dict[str, Any] | None = None
    last_error: dict[str, Any] | None = None

    def _ensure_assistant(timestamp: int, event_id: str) -> dict[str, Any]:
        nonlocal current_assistant
        if current_assistant is None:
            current_assistant = {
                "id": f"subagent-turn-{current_turn_id or event_id}",
                "role": "assistant",
                "content": "",
                "timestamp": run_started_at or timestamp,
                "blocks": [],
                "turn_id": current_turn_id or f"subagent-turn-{event_id}",
                "is_streaming": True,
            }
        return current_assistant

    def _flush_run() -> None:
        nonlocal current_user, current_assistant, tool_records
        nonlocal run_started_at, current_turn_id, final_text, final_source, terminal_event, last_error
        nonlocal final_item_id, final_status
        nonlocal final_message_text
        if current_user is None and current_assistant is None and terminal_event is None:
            current_assistant = None
            tool_records = {}
            run_started_at = 0
            current_turn_id = ""
            final_text = ""
            final_source = "retained"
            final_item_id = ""
            final_status = "completed"
            final_message_text = ""
            terminal_event = None
            last_error = None
            return
        if current_assistant is None and current_user is not None and terminal_event is None:
            messages.append(current_user)
            current_user = None
            tool_records = {}
            run_started_at = 0
            current_turn_id = ""
            final_text = ""
            final_source = "retained"
            final_item_id = ""
            final_status = "completed"
            final_message_text = ""
            terminal_event = None
            last_error = None
            return
        assistant = _ensure_assistant(
            int((terminal_event or {}).get("ts_ms") or run_started_at),
            str((terminal_event or {}).get("event_id") or "terminal"),
        )
        blocks = assistant.get("blocks")
        if not isinstance(blocks, list):
            blocks = []
            assistant["blocks"] = blocks
        if final_text:
            # The durable terminal observation updates the actual streamed
            # item. A snapshot must not replace its identity or erase earlier
            # visible items that the incremental consumer already received.
            item_id = final_item_id or f"{assistant['id']}-final"
            final_block = {
                "type": "text",
                "item_id": item_id,
                "content": final_text,
                "source": final_source,
                "status": "completed" if terminal_event else final_status,
                "is_streaming": terminal_event is None and final_status not in {"completed", "partial", "cancelled"},
            }
            for block_index, block in enumerate(blocks):
                if block.get("type") == "text" and block.get("item_id") == item_id:
                    blocks[block_index] = final_block
                    break
            else:
                blocks.append(final_block)
            assistant["content"] = final_message_text or final_text
        if terminal_event is not None:
            terminal_payload = terminal_event.get("payload")
            if not isinstance(terminal_payload, dict):
                terminal_payload = {}
            assistant["turn_id"] = current_turn_id or str(
                terminal_payload.get("turn_id") or terminal_payload.get("run_id") or assistant["id"]
            )
            raw_status = str(terminal_payload.get("status") or "completed").strip().lower()
            terminal_status = "interrupted" if raw_status in {"cancelled", "canceled"} else raw_status
            if terminal_status not in {"completed", "partial", "failed", "interrupted"}:
                terminal_status = "failed"
            terminal_ts = _timestamp(terminal_event)
            raw_duration = terminal_payload.get("duration_ms")
            # turn_started is the canonical start even when preflight fails
            # before user_prompt. Legacy journals begin at their first retained
            # assistant/tool observation, never at Unix epoch zero.
            start_ts = run_started_at or int(assistant["timestamp"])
            try:
                duration_ms = int(raw_duration) if raw_duration is not None else max(0, terminal_ts - start_ts)
            except (TypeError, ValueError):
                duration_ms = max(0, terminal_ts - start_ts)
            assistant["completed_at"] = terminal_ts
            assistant["duration_ms"] = max(0, duration_ms)
            assistant["terminal_status"] = terminal_status
            assistant["termination_reason"] = str(
                terminal_payload.get("reason") or terminal_payload.get("termination_reason") or terminal_status
            )
            failure_message = public_text(
                terminal_payload.get("failure_message")
                or terminal_payload.get("error"),
                max_chars=12_000,
            ).strip()
            if not failure_message and terminal_status == "failed" and last_error is not None:
                failure_message = public_text(
                    last_error.get("message"),
                    max_chars=12_000,
                ).strip()
            if not failure_message and terminal_status == "failed":
                failure_message = public_text(
                    terminal_payload.get("summary"),
                    max_chars=12_000,
                ).strip()
            if failure_message:
                assistant["failure_message"] = failure_message
                recoverable = terminal_payload.get("failure_recoverable", (last_error or {}).get("recoverable"))
                if isinstance(recoverable, bool):
                    assistant["failure_recoverable"] = recoverable
            assistant["is_streaming"] = False
            if not final_text and not final_message_text:
                summary = public_text(terminal_payload.get("summary"), max_chars=262_144).strip()
                if summary:
                    assistant["content"] = summary
                    blocks[:] = [
                        block for block in blocks
                        if block.get("type") != "text"
                        or block.get("source") not in {"model_final", "reply", "recovery", "partial"}
                    ]
                    blocks.append({
                        "type": "text",
                        "item_id": f"{assistant['id']}-final",
                        "content": summary,
                        "source": "partial" if terminal_status in {"partial", "interrupted"} else "retained",
                        "status": "completed",
                        "is_streaming": False,
                    })
        # Reconstruct raw deltas before applying the public text boundary; a
        # secret can straddle chunks and truncation must not change offsets.
        assistant["content"] = public_text(assistant.get("content"), max_chars=262_144)
        for index, block in enumerate(blocks):
            if block.get("type") == "thinking":
                block = materialize_content_block(block)
                blocks[index] = block
            if block.get("type") in {"text", "thinking"}:
                block["content"] = public_text(block.get("content"), max_chars=262_144)
        if blocks:
            assistant["blocks"] = blocks
        if current_turn_id:
            previous_tools[current_turn_id] = blocks, tool_records
        if current_user is not None:
            messages.extend((current_user, assistant))
        else:
            # Pre-boundary journals may begin with a tool event. Preserve that
            # evidence as one assistant transcript item instead of inventing a
            # blank user turn that the main reducer would render as a fake task.
            messages.append(assistant)
        current_user = None
        current_assistant = None
        tool_records = {}
        run_started_at = 0
        current_turn_id = ""
        final_text = ""
        final_source = "retained"
        final_item_id = ""
        final_status = "completed"
        final_message_text = ""
        terminal_event = None
        last_error = None

    for index, raw_event in enumerate(raw_events):
        if not isinstance(raw_event, dict):
            continue
        event_type = str(raw_event.get("event_type") or "").strip()
        payload = raw_event.get("payload")
        if not isinstance(payload, dict):
            payload = {}
        event_id = str(raw_event.get("event_id") or f"subagent-event-{index}")
        timestamp = _timestamp(raw_event)

        if event_type == "system" and payload.get("lifecycle") == "turn_started":
            _flush_run()
            run_started_at = timestamp
            current_turn_id = str(payload.get("turn_id") or payload.get("run_id") or "")
            continue

        if event_type == "system" and payload.get("lifecycle") == "turn_diff_updated":
            assistant = _ensure_assistant(timestamp, event_id)
            thread_id = str(payload.get("thread_id") or payload.get("conversation_id") or "")
            turn_diff = {
                **payload,
                "conversation_id": thread_id,
                "message_id": assistant["id"],
                "turn_id": current_turn_id or str(payload.get("turn_id") or ""),
            }
            projected = project_public_transcript_message({"id": assistant["id"], "role": "assistant", "content": "",
                "metadata": {"turn_diff": turn_diff}})
            if isinstance(projected.get("metadata"), dict):
                assistant["metadata"] = projected["metadata"]
            continue

        if event_type == "system" and payload.get("lifecycle") == "subagent_delegation_updated":
            parent_message_id = payload.get("parent_message_id")
            parent_tool_call_id = payload.get("parent_tool_call_id")
            delegation = payload.get("delegation")
            if not parent_message_id or not parent_tool_call_id or not isinstance(delegation, dict):
                continue
            assistant = (
                current_assistant
                if current_assistant is not None and current_assistant.get("id") == parent_message_id
                else next((message for message in messages if message.get("id") == parent_message_id), None)
            )
            if assistant is not None:
                for block in assistant.get("blocks") or []:
                    if (
                        isinstance(block, dict)
                        and block.get("type") == "tool_call"
                        and isinstance(block.get("record"), dict)
                        and block["record"].get("id") == parent_tool_call_id
                    ):
                        record = block["record"]
                        record["delegations"] = merge_delegation_facts(record.get("delegations", []), [delegation])
            continue

        if event_type == "user_prompt":
            if current_user is not None or terminal_event is not None:
                _flush_run()
            content = public_text(payload.get("content") or payload.get("prompt"), max_chars=262_144).strip()
            if not content:
                continue
            current_user = {
                "id": event_id,
                "role": "user",
                "content": content,
                "timestamp": timestamp,
            }
            if not current_turn_id:
                current_turn_id = str(payload.get("turn_id") or payload.get("run_id") or "")
            if not run_started_at:
                run_started_at = timestamp
            continue

        if event_type == "assistant":
            assistant = _ensure_assistant(timestamp, event_id)
            content = public_text(payload.get("content") or payload.get("text"), max_chars=262_144).strip()
            if content:
                if payload.get("message_only"):
                    final_message_text = content
                    assistant["content"] = content
                    continue
                final_text = content
                final_source = str(payload.get("answer_source") or payload.get("source") or "retained")
                final_item_id = str(payload.get("item_id") or final_item_id)
                final_status = "completed"
            continue

        if event_type == "system" and payload.get("lifecycle") == "provider_progress":
            provider_state = str(payload.get("provider_state") or payload.get("providerState") or "")
            error = public_text(payload.get("error_message"), max_chars=12_000).strip()
            if (payload.get("visibility") not in {"timeline", "compact"}
                    or provider_state not in {"reconnecting", "failed"} or not error):
                continue
            message = public_text(payload.get("message") or payload.get("summary"), max_chars=12_000).strip()
            source_id = str(payload.get("operation_id") or payload.get("id") or event_id)
            span_id = str(payload.get("provider_span_id") or "")
            retry = int(payload.get("retry_attempt") or 0)
            assistant = _ensure_assistant(timestamp, event_id)
            assistant["blocks"].append({
                "type": "progress", "id": f"{source_id}:error:{span_id}:{provider_state}:{retry}",
                "operationId": source_id, "stage": "status", "phase": "recover",
                "status": "failed" if provider_state == "failed" else "info",
                "message": message, "visibility": payload["visibility"],
                "providerState": provider_state, "errorMessage": error,
                "detail": public_text(payload.get("detail"), max_chars=12_000),
                "retryAttempt": retry, "maxRetries": int(payload.get("max_retries") or 0),
                "retryAfterMs": int(payload.get("retry_after_ms") or 0), "timestamp": timestamp,
                **({"statusCode": payload["status_code"]} if payload.get("status_code") is not None else {}),
                **({"providerErrorCode": payload["provider_error_code"]} if payload.get("provider_error_code") else {}),
            })
            continue

        if event_type in {"tool_use", "tool_result"}:
            if event_type == "tool_use":
                tool_call = payload.get("tool_call")
                if not isinstance(tool_call, dict):
                    raise ValueError(f"Subagent journal tool use {event_id!r} has no tool_call object")
                call_id = str(tool_call.get("id") or "").strip()
                tool_name = str(tool_call.get("name") or "").strip()
                if not call_id:
                    raise ValueError(f"Subagent journal tool use {event_id!r} has no call id")
                if not tool_name:
                    raise ValueError(f"Subagent journal tool use {call_id!r} has no tool name")
                fact = tool_call
            else:
                call_id = str(payload.get("tool_call_id") or payload.get("call_id") or "").strip()
                if not call_id:
                    raise ValueError(f"Subagent journal tool result {event_id!r} has no call id")
                # Older synthetic results only retained the tool_use event link.
                origin = cell_uses.get(str(raw_event.get("parent_event_id") or ""))
                if origin and (origin["id"] != call_id or any(
                    payload.get(key) and payload[key] != origin.get(key) for key in ("turn_id", "call_source")
                )):
                    continue
                fact = origin or payload

            # Codex thread_history.rs turn_mut/upsert_item resolves a scoped
            # callback against its original turn, even after a new turn starts.
            source = fact.get("call_source")
            is_cell = isinstance(source, dict) and source.get("kind") == "code_mode"
            turn_id = str(fact.get("turn_id") or "")
            if is_cell and turn_id and current_turn_id and turn_id != current_turn_id:
                target = previous_tools.get(turn_id)
                if target is None:
                    continue
                blocks, records = target
                if call_id not in records and (event_type == "tool_result" or source.get("parent_call_id") not in records):
                    continue
            else:
                blocks = _ensure_assistant(timestamp, event_id)["blocks"]
                records = tool_records
            if is_cell:
                if call_id in records and records[call_id].get("callSource") != source:
                    continue
                if event_type == "tool_use":
                    cell_uses[event_id] = fact

        if event_type == "tool_use":
            public_call = project_public_tool_call({
                **tool_call,
                "id": call_id,
                "name": tool_name,
                "args": tool_call.get("arguments", tool_call.get("args", {})),
                "status": str(tool_call.get("status") or "running"),
                "started_at": timestamp,
            })
            record = records.get(call_id)
            if record is None:
                record = public_call
                records[call_id] = record
                blocks.append({"type": "tool_call", "record": record})
            else:
                started_at = min(int(record.get("startedAt") or timestamp), timestamp)
                record.clear()
                record.update(public_call)
                record["startedAt"] = started_at
            continue

        if event_type == "tool_result":
            raw_status = str(payload.get("status") or "").strip().lower()
            status = {
                "completed": "success", "success": "success", "failed": "failed",
                "error": "failed", "blocked": "blocked", "partial": "partial",
                "timeout": "timeout", "cancelled": "cancelled", "canceled": "cancelled",
            }.get(raw_status, "failed")
            if bool(payload.get("synthetic")) and status == "success":
                status = "failed"
            output = public_text(payload.get("content") or payload.get("output"), max_chars=60_000)
            result_started_at: int | None = None
            raw_started_at = payload.get("started_at", payload.get("startedAt"))
            if raw_started_at is not None:
                try:
                    result_started_at = int(raw_started_at)
                except (TypeError, ValueError) as exc:
                    raise ValueError(
                        f"Subagent journal tool result {call_id!r} has an invalid started_at"
                    ) from exc
            result_finished_at = timestamp
            raw_finished_at = payload.get("finished_at", payload.get("finishedAt"))
            if raw_finished_at is not None:
                try:
                    result_finished_at = int(raw_finished_at)
                except (TypeError, ValueError) as exc:
                    raise ValueError(
                        f"Subagent journal tool result {call_id!r} has an invalid finished_at"
                    ) from exc
            record = records.get(call_id)
            if record is None:
                tool_name = str(payload.get("tool_name") or payload.get("name") or "").strip()
                if not tool_name:
                    raise ValueError(
                        f"Subagent journal tool result {call_id!r} has no matching tool use or tool name"
                    )
                record = project_public_tool_call({
                    **payload,
                    "id": call_id,
                    "name": tool_name,
                    "args": {},
                    "status": status,
                    "started_at": result_started_at if result_started_at is not None else timestamp,
                    "finished_at": result_finished_at,
                    "summary": output,
                    "output_preview": output,
                })
                records[call_id] = record
                blocks.append({"type": "tool_call", "record": record})
            else:
                raw_duration = payload.get("duration_ms")
                if raw_duration is not None:
                    try:
                        duration_ms = max(0, int(raw_duration))
                    except (TypeError, ValueError) as exc:
                        raise ValueError(
                            f"Subagent journal tool result {call_id!r} has an invalid duration_ms"
                        ) from exc
                else:
                    duration_ms = max(
                        0,
                        result_finished_at - int(record.get("startedAt") or result_finished_at),
                    )
                projected = project_public_tool_call({
                    **record,
                    **payload,
                    "id": call_id,
                    "name": str(record.get("name") or payload.get("tool_name") or ""),
                    "args": record.get("args") if isinstance(record.get("args"), dict) else {},
                    "status": status,
                    "started_at": result_started_at if result_started_at is not None else record.get("startedAt", timestamp),
                    "finished_at": result_finished_at,
                    "duration_ms": duration_ms,
                    "summary": output,
                    "output_preview": output,
                })
                if record.get("delegations") or projected.get("delegations"):
                    projected["delegations"] = merge_delegation_facts(record.get("delegations", []), projected.get("delegations", []))
                record.clear()
                record.update(projected)
            superseded_ids = {
                str(item).strip()
                for item in (
                    payload.get("superseded_tool_call_ids")
                    or payload.get("supersededToolCallIds")
                    or []
                )
                if str(item or "").strip()
            }
            for superseded_id in superseded_ids:
                superseded = records.get(superseded_id)
                if superseded is None:
                    continue
                superseded["temporaryRemoved"] = True
                superseded.pop("diff", None)
            continue

        if event_type == "progress" and payload.get("kind") == "reasoning_summary":
            assistant = _ensure_assistant(timestamp, event_id)
            append_thinking_block(assistant["blocks"], str(payload.get("content") or ""), {
                key: payload[key] for key in ("source", "visibility", "phase", "provider_reasoning_type", "item_id", "content_index") if key in payload
            })
            continue

        if event_type == "progress" and str(payload.get("kind") or "") == "assistant_message":
            assistant = _ensure_assistant(timestamp, event_id)
            blocks = assistant["blocks"]
            item_id = str(payload.get("item_id") or event_id).strip()
            existing_block = next((
                block for block in blocks
                if block.get("type") == "text" and block.get("item_id") == item_id
            ), None)
            if "content_delta" in payload:
                previous = str(existing_block.get("content") or "") if existing_block else ""
                if payload.get("content_offset") != len(previous):
                    raise ValueError(f"Subagent journal text delta {item_id!r} has a discontinuous offset")
                content = previous + str(payload["content_delta"])
            else:
                content = str(payload.get("content") or "")
            source = str(payload.get("source") or "pending").strip() or "pending"
            if source in {"model_final", "partial", "retained"}:
                final_text = content
                final_source = source
                final_item_id = item_id
                final_status = str(payload.get("status") or "running").strip().lower()
            status = str(payload.get("status") or "running").strip().lower()
            block = {
                "type": "text",
                "item_id": item_id,
                "content": content,
                "source": source,
                "status": status,
                "is_streaming": status not in {"completed", "partial", "cancelled"},
            }
            replaced = False
            for block_index, existing in enumerate(blocks):
                if existing.get("type") == "text" and existing.get("item_id") == item_id:
                    blocks[block_index] = block
                    replaced = True
                    break
            if not replaced:
                blocks.append(block)
            assistant["content"] = content
            assistant["is_streaming"] = True
            continue

        if event_type == "system" and payload.get("lifecycle") == "context_compaction_item":
            compaction_item = payload.get("item")
            if not isinstance(compaction_item, dict):
                continue
            from backend.agent.turn_state import project_context_compaction_item
            assistant = _ensure_assistant(timestamp, event_id)
            project_context_compaction_item(assistant["blocks"], compaction_item)
            continue

        if event_type == "system" and bool(payload.get("transcript_only")):
            item_id = str(payload.get("item_id") or event_id)
            status = str(payload.get("status") or "completed").strip().lower()
            visibility = str(payload.get("visibility") or "timeline").strip().lower()
            if status == "retracted" or visibility in {"hidden", "internal", "debug", "redacted"}:
                if current_assistant is not None:
                    current_assistant["blocks"][:] = [
                        block for block in current_assistant["blocks"]
                        if block.get("type") != "process" or block.get("id") != item_id
                    ]
                continue
            content = public_text(payload.get("content"), max_chars=262_144).strip()
            if content:
                assistant = _ensure_assistant(timestamp, event_id)
                blocks = assistant["blocks"]
                process_block = {
                    "type": "process",
                    "id": item_id,
                    "item_kind": str(payload.get("kind") or "process_text"),
                    "content": content,
                    "source": str(payload.get("source") or "model_preamble"),
                    "status": status,
                    "visibility": visibility,
                    "timestamp": timestamp,
                }
                for block_index, block in enumerate(blocks):
                    if block.get("type") == "process" and block.get("id") == item_id:
                        process_block["timestamp"] = block["timestamp"]
                        blocks[block_index] = process_block
                        break
                else:
                    blocks.append(process_block)
            continue

        if event_type == "system" and str(payload.get("lifecycle") or "") == "error":
            last_error = payload
            continue

        if event_type == "terminal":
            terminal_event = raw_event

    _flush_run()
    return messages
