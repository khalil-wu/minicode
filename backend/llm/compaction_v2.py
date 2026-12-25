"""Source Responses V2 compaction requests and bounded retained input."""

from __future__ import annotations

from contextlib import aclosing
from copy import deepcopy
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING

from backend.llm.base import LLMMessage, SideQueryOptions, estimate_responses_item_tokens
from backend.llm.native_compaction import NATIVE_COMPACTION_TYPE, native_compaction_windows, validate_compaction_window
from backend.llm.responses_input import _responses_function_call_output_item
from backend.mcp.result_projection import _truncate_text

if TYPE_CHECKING:
    from backend.config import LLMSettings


def _tokens(text: str) -> int:
    return (len(text.encode("utf-8")) + 3) // 4


def _part_tokens(part: dict, *, charge_images: bool) -> int:
    if part["type"] in {"input_text", "output_text"}:
        return _tokens(part["text"])
    if charge_images and part["type"] == "input_image":
        if "image_url" not in part:
            return 10_000 if part.get("detail") == "original" else (7373 + 3) // 4
        from backend.mcp.result_projection import mcp_output_visible_bytes

        return (mcp_output_visible_bytes([part]) + 3) // 4
    return 0


def _bounded_parts(content: list[dict], remaining: int, *, charge_images: bool):
    if not charge_images or not any(part["type"] == "input_image" for part in content):
        bounded = []
        for index, part in enumerate(content):
            if part["type"] in {"input_text", "output_text"}:
                if remaining <= 0:
                    continue
                text = _truncate_text(part["text"], "tokens", remaining)
                remaining = max(0, remaining - _tokens(part["text"]))
                if text:
                    bounded.append((index, {**part, "text": text}))
            else:
                bounded.append((index, part))
        return bounded
    # Retain later content, with an image and its harness labels as one unit.
    bounded = []
    end = len(content)
    while end:
        index = end - 1
        if content[index]["type"] == "input_text" and content[index]["text"] == "</image>" and index and content[index - 1]["type"] == "input_image":
            index -= 1
        if content[index]["type"] == "input_image":
            start = index
            if start and content[start - 1]["type"] == "input_text" and (
                    content[start - 1]["text"] == "<image>" or (
                        content[start - 1]["text"].startswith("<image name=") and content[start - 1]["text"].endswith(">"))):
                start -= 1
            cost = sum(_part_tokens(part, charge_images=True) for part in content[start:end])
            if cost <= remaining:
                bounded.extend((position, content[position]) for position in range(end - 1, start - 1, -1))
                remaining -= cost
            else:
                remaining = 0
            end = start
            continue
        part = content[index]
        if part["type"] in {"input_text", "output_text"}:
            if remaining:
                text = _truncate_text(part["text"], "tokens", remaining)
                remaining = max(0, remaining - _tokens(part["text"]))
                if text:
                    bounded.append((index, {**part, "text": text}))
        else:
            bounded.append((index, part))
        end -= 1
    bounded.reverse()
    return bounded


def _retained_agent_item(item: dict) -> bool:
    content = item["content"]
    first = content[0] if content else {}
    text = first.get("text", "")
    descendant = item["author"].startswith(item["recipient"] + "/")
    if text.startswith("Message Type: FINAL_ANSWER\n") or descendant and text.startswith(("Message Type: MESSAGE\n", "Message Type: CHANNEL_POST\n")):
        return False
    return estimate_responses_item_tokens(item) <= 10_000


def _is_retained_client_tool_output_item(item: dict) -> bool:
    if item.get("type") != "function_call_output":
        return False
    call_id = item.get("call_id")
    if call_id is not None and (not isinstance(call_id, str) or call_id.strip()):
        return False
    name = item.get("name")
    return isinstance(name, str) and bool(name.strip())


def _is_retained_client_developer_item(item: dict) -> bool:
    return (
        item.get("type") == "message"
        and item.get("role") == "developer"
        and bool(item.get("client_authored"))
    )


def _is_retained_pending_mail(item: dict, seq: int | None, first_pending_seq: int) -> bool:
    """Retain unsampled mail up to the 10k-token bound (compact_pending_input.rs:21-29)."""
    return (
        item.get("type") == "agent_message"
        and seq is not None
        and seq >= first_pending_seq
        and estimate_responses_item_tokens(item) <= 10_000
    )


def _message_sequence(message: LLMMessage) -> int | None:
    raw = getattr(message, "timestamp_ms", None)
    if raw is None or isinstance(raw, bool):
        return None
    try:
        seq = int(raw)
    except (TypeError, ValueError):
        return None
    return seq if seq > 0 else None


def _window_item_sequences(window: dict) -> list[int | None]:
    output = window.get("output") or []
    raw_seqs = window.get("item_sequences")
    if isinstance(raw_seqs, list) and len(raw_seqs) == len(output):
        parsed: list[int | None] = []
        for entry in raw_seqs:
            if entry is None or isinstance(entry, bool):
                parsed.append(None)
            else:
                try:
                    val = int(entry)
                except (TypeError, ValueError):
                    val = 0
                parsed.append(val if val > 0 else None)
        return parsed
    return [None] * len(output)


def _pending_mail_sequence(messages: list[LLMMessage], sampled_through: int | None) -> int | None:
    """Find the earliest unsampled agent_message sequence (compact_pending_input.rs:12-19)."""
    if sampled_through is None:
        return None
    earliest: int | None = None
    for message in messages:
        windows = native_compaction_windows(message)
        if windows:
            for window in windows:
                for item, seq in zip(window["output"], _window_item_sequences(window)):
                    if item.get("type") == "agent_message" and seq is not None and seq > sampled_through:
                        if earliest is None or seq < earliest:
                            earliest = seq
            continue
        if message.input_origin == "agent":
            seq = _message_sequence(message)
            if seq is not None and seq > sampled_through and any(
                isinstance(item, dict) and item.get("type") == "agent_message"
                for item in (message.provider_items or ())
            ):
                if earliest is None or seq < earliest:
                    earliest = seq
    return earliest


def _strip_non_wire_tool_output_fields(item: dict) -> dict:
    cleaned = deepcopy(item)
    cleaned.pop("retain", None)
    return cleaned


def _insert_summary(
    retained: list[dict],
    retained_sequences: list[int | None],
    summary: dict,
    pending_sequence: int | None,
) -> tuple[list[dict], list[int | None]]:
    """Position the compaction checkpoint before pending unsampled mail (compact_pending_input.rs:31-49)."""
    position = len(retained)
    if pending_sequence is not None:
        for index, seq in enumerate(retained_sequences):
            if seq is not None and seq >= pending_sequence:
                position = index
                break
    return (
        [*retained[:position], summary, *retained[position:]],
        [*retained_sequences[:position], None, *retained_sequences[position:]],
    )


def _select_retained_input(
    adapter,
    messages: list[LLMMessage],
    *,
    max_tokens: int = 64_000,
    charge_images: bool = True,
    retain_client_developer_messages: bool = False,
    retain_client_tool_outputs: bool = True,
    sampled_through: int | None = None,
) -> tuple[list[dict], list[int | None], int | None]:
    pending_sequence = _pending_mail_sequence(messages, sampled_through)
    candidates: list[tuple[dict, int | None]] = []
    for message in messages:
        windows = native_compaction_windows(message)
        if windows:
            for window in windows:
                context_ids = set(window.get("additional_context_item_ids", ()))
                for item, seq in zip(window["output"], _window_item_sequences(window)):
                    # Active input is restored independently of generic retention.
                    if item.get("id") in context_ids:
                        continue
                    if (
                        item.get("role") == "user"
                        or (
                            item.get("type") == "agent_message"
                            and (
                                _retained_agent_item(item)
                                or (
                                    pending_sequence is not None
                                    and _is_retained_pending_mail(item, seq, pending_sequence)
                                )
                            )
                        )
                        or (retain_client_tool_outputs and _is_retained_client_tool_output_item(item))
                        or (retain_client_developer_messages and _is_retained_client_developer_item(item))
                    ):
                        candidates.append((deepcopy(item), seq))
        elif message.input_origin == "agent":
            seq = _message_sequence(message)
            for item in message.provider_items:
                if item.get("type") == "agent_message" and (
                    _retained_agent_item(item)
                    or (
                        pending_sequence is not None
                        and _is_retained_pending_mail(item, seq, pending_sequence)
                    )
                ):
                    candidates.append((deepcopy(item), seq))
        elif message.client_authored or (
            message.content_kind == "turn.tool_output"
            and bool((message.content_metadata or {}).get("retain"))
        ):
            seq = _message_sequence(message)
            retained_items = [
                _strip_non_wire_tool_output_fields(item)
                for item in message.provider_items
                if isinstance(item, dict) and _is_retained_client_tool_output_item(item)
            ] if retain_client_tool_outputs else []
            if retained_items:
                candidates.extend((item, seq) for item in retained_items)
            elif (
                retain_client_tool_outputs
                and message.role == "tool"
                and not (message.tool_call_id or "").strip()
                and bool((message.name or "").strip())
            ):
                candidates.append((_responses_function_call_output_item(message), seq))
            elif retain_client_developer_messages and message.role == "developer" and message.client_authored:
                dev_items = [
                    {**deepcopy(item), "client_authored": True}
                    for item in message.provider_items
                    if isinstance(item, dict) and item.get("role") == "developer"
                ]
                if dev_items:
                    candidates.extend((item, seq) for item in dev_items)
                elif (message.content or "").strip():
                    candidates.append((
                        {
                            "type": "message",
                            "role": "developer",
                            "content": [{"type": "input_text", "text": message.content}],
                            "client_authored": True,
                        },
                        seq,
                    ))
        elif message.role == "user" and (message.is_user_input or message.input_origin == "hook"
                or (message.accepted_input or {}).get("kind") in {"user.goal", "user.goal.omitted"}):
            seq = _message_sequence(message)
            accepted_id = (message.accepted_input or {}).get("model_item_id")
            if accepted_id is not None or message.input_origin == "supplied_history":
                retained_message = message
            else:
                retained_message = replace(message, content=message.user_text_parts()[-1], runtime_context="")
            items = adapter._build_responses_input([retained_message])
            candidates.extend(
                ({"type": "message", **item}, seq)
                for item in items
                if accepted_id is None or item.get("id") == accepted_id
            )
    retained: list[tuple[dict, int | None]] = []
    remaining = max_tokens
    for item, seq in reversed(candidates):
        if remaining <= 0:
            break
        item_type = item.get("type")
        if item_type in {"agent_message", "function_call_output"}:
            count = max(1, estimate_responses_item_tokens(item))
            if count <= remaining:
                retained.append((item, seq))
                remaining -= count
            continue
        content = item["content"]
        if isinstance(content, str):
            content = [{"type": "input_text", "text": content}]
            item = {**item, "content": content}
        count = max(1, sum(_part_tokens(part, charge_images=charge_images) for part in content))
        if count <= remaining:
            retained.append((item, seq))
            remaining -= count
            continue
        bounded_parts = _bounded_parts(content, remaining, charge_images=charge_images)
        positions = [index for index, _ in bounded_parts]
        bounded = [part for _, part in bounded_parts]
        if bounded:
            item = {**item, "content": bounded}
            metadata = item.get("internal_chat_message_metadata_passthrough")
            if metadata is not None:
                item["internal_chat_message_metadata_passthrough"] = {
                    key: [value[index] if index < len(value) else
                        "unknown" if key == "content_item_kinds" else {"provenance": {"type": "unknown"}}
                        for index in positions] if key in {"content_item_kinds", "content_item_metadata"} else value
                    for key, value in metadata.items()}
            retained.append((item, seq))
        remaining = 0
    retained.reverse()
    return (
        [item for item, _ in retained],
        [seq for _, seq in retained],
        pending_sequence,
    )


def retained_input(
    adapter,
    messages: list[LLMMessage],
    *,
    max_tokens: int = 64_000,
    charge_images: bool = True,
    retain_client_developer_messages: bool = False,
    retain_client_tool_outputs: bool = True,
    sampled_through: int | None = None,
) -> list[dict]:
    items, _, _ = _select_retained_input(
        adapter,
        messages,
        max_tokens=max_tokens,
        charge_images=charge_images,
        retain_client_developer_messages=retain_client_developer_messages,
        retain_client_tool_outputs=retain_client_tool_outputs,
        sampled_through=sampled_through,
    )
    return items


@dataclass(frozen=True)
class PreparedCompaction:
    settings: LLMSettings = field(repr=False)
    payload: dict = field(repr=False)
    retained: list = field(repr=False)
    origin: str
    request_url: str
    headers: dict = field(repr=False)
    retained_sequences: list[int | None] = field(default_factory=list, repr=False)
    pending_mail_sequence: int | None = None


def prepare_request(
    adapter,
    messages,
    *,
    tools,
    metadata,
    sampled_through: int | None = None,
) -> PreparedCompaction:
    adapter.validate_context(messages)
    settings = adapter._settings
    payload, _, _ = adapter._responses_request_payload(messages, tools, metadata)
    payload["input"].append({"type": "compaction_trigger"})
    # Compaction produces encrypted context, irrespective of the answer's schema.
    if "text" in payload:
        payload["text"] = {key: value for key, value in payload["text"].items() if key != "format"}
        if not payload["text"]:
            payload.pop("text")
    retained_items, retained_sequences, pending_mail_sequence = _select_retained_input(
        adapter,
        messages,
        charge_images=adapter._compaction_image_budget,
        retain_client_developer_messages=bool(
            getattr(adapter, "_retain_client_developer_messages", False)
        ),
        retain_client_tool_outputs=bool(
            getattr(adapter, "_retain_client_tool_outputs", True)
        ),
        sampled_through=sampled_through,
    )
    return PreparedCompaction(
        settings,
        payload,
        retained_items,
        adapter.native_context_origin,
        adapter._responses_url(),
        adapter._responses_headers(),
        retained_sequences=retained_sequences,
        pending_mail_sequence=pending_mail_sequence,
    )


async def compact(adapter, messages, *, tools, metadata, turn_context, background=False, prepared=None, on_retry=None):
    from backend.llm.openai_adapter import _responses_detach_provider_json, _get_attr_or_item, ResponsesStreamError

    request = prepared if prepared is not None else prepare_request(adapter, messages, tools=tools, metadata=metadata)
    settings, payload = request.settings, request.payload
    raw_stream_limit = getattr(adapter, "_compaction_stream_max_retries", None)
    foreground_retries = (
        2
        if raw_stream_limit is None or isinstance(raw_stream_limit, bool)
        else min(max(0, int(raw_stream_limit)), 2)
    )
    options = SideQueryOptions(operation="compact", enable_prompt_cache=False,
        max_retries=0 if background else foreground_retries, query_source="compact")
    foreground_websocket = settings.responses_websocket and not background
    disconnect_reason = None

    async def report_retry(error, attempt):
        from backend.llm.errors import sanitize_llm_error_message

        # Release builds hide the first WebSocket reconnect. A switch is
        # announced after Retry-After, before the first HTTP attempt.
        if attempt and (not disconnect_reason or (attempt == 1 and adapter.responses_stream_transport == "websocket")):
            return
        detail = (f"stream disconnected before completion: {disconnect_reason}" if disconnect_reason
                  else sanitize_llm_error_message(error, include_provider_details=False))
        await on_retry(attempt, foreground_retries, detail)

    async def complete(_messages, *, context):
        nonlocal disconnect_reason
        disconnect_reason = None
        adapter.annotate_side_call(context, provider=settings.provider, model_id=settings.model)
        request_metadata = {**(metadata or {}), **context.request_metadata()}
        # compact_remote_v2.rs::run_remote_compaction_request_v2 uses the
        # foreground client's transport. Background work takes a read-only
        # copy of the turn route and never leases the foreground websocket.
        if foreground_websocket:
            async with aclosing(await adapter._acquire_responses_websocket(request_metadata)) as websocket:
                stream = adapter._emit_responses_websocket_events(payload, request=websocket,
                    metadata=request_metadata, wire_payload_sink=None, base_headers=request.headers,
                    request_url=request.request_url, proxy_mode=settings.proxy_mode)
                try:
                    return await collect(stream, context=context, websocket=websocket)
                finally:
                    if websocket.disconnect_reason:
                        disconnect_reason = websocket.disconnect_reason
        wire = await adapter._prepare_http_request(payload, metadata=request_metadata,
            base_headers=request.headers)
        stream = adapter._emit_responses_http_stream_events(payload, metadata=request_metadata,
            prepared=wire, update_turn_state=not background, request_url=request.request_url)
        return await collect(stream, context=context)

    async def collect(stream, *, context, websocket=None):
        nonlocal disconnect_reason
        items = []
        completed = None
        async with aclosing(stream):
            async for event in stream:
                kind = _get_attr_or_item(event, "type", "")
                if kind == "response.output_item.done":
                    items.append(_responses_detach_provider_json(event.item))
                elif kind in {"response.completed", "response.incomplete"}:
                    response = event.response
                    adapter.record_non_stream_usage(_get_attr_or_item(response, "usage", None),
                        provider=settings.provider, model_id=settings.model, input_includes_cache_read=True, context=context)
                    if kind == "response.incomplete":
                        raise RuntimeError("Remote compaction V2 response is incomplete")
                    completed = response
                    break
                elif kind in {"error", "response.error", "response.failed"}:
                    response = _get_attr_or_item(event, "response", event)
                    # Wrapped WebSocket failures may carry status and Retry-After
                    # beside the error object. Preserve both layers for parsing.
                    error = _get_attr_or_item(response, "error", None)
                    raise ResponsesStreamError(kind, error if isinstance(error, str) else response,
                                               fallback="Remote compaction V2 failed")
        if completed is None:
            disconnect_reason = "stream closed before response.completed"
            raise RuntimeError("Remote compaction V2 stream closed before response.completed")
        outputs = [item for item in items if item.get("type") == "compaction"]
        if len(outputs) != 1:
            raise ValueError(f"Remote compaction V2 expected exactly one compaction output item, got {len(outputs)}")
        window_output, window_sequences = _insert_summary(
            request.retained,
            request.retained_sequences,
            outputs[0],
            request.pending_mail_sequence,
        )
        window_payload = {
            "type": NATIVE_COMPACTION_TYPE,
            "origin": request.origin,
            "model": settings.model,
            "response_id": _get_attr_or_item(completed, "id", ""),
            "output": window_output,
            "compaction_model_hash": settings.comp_hash,
        }
        if any(seq is not None for seq in window_sequences):
            window_payload["item_sequences"] = window_sequences
        window = validate_compaction_window(window_payload)
        if websocket is not None:
            websocket.accepted = websocket.matches_completed_items(items)
        context.record["compaction_output_items"] = len(window["output"])
        return LLMMessage(role="assistant", provider_items=[window])

    return await adapter._run_auxiliary_call(messages, options=options, turn_context=turn_context, complete=complete,
        switch_transport=adapter.try_fallback_transport if foreground_websocket else None,
        on_retry=report_retry if on_retry is not None and not background else None)
