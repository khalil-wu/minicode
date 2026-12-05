"""Project host-admitted input and tool results into Responses items."""
from __future__ import annotations

from copy import deepcopy
import json
import re
from typing import Any, Literal, TYPE_CHECKING

if TYPE_CHECKING:
    from backend.llm.base import LLMMessage, ToolCallEvent


def agent_message_response_item(*, author: str, recipient: str, content: str = "",
    encrypted_content: str | None = None, trigger_turn: bool,
    message_type: Literal["MESSAGE", "NEW_TASK", "FINAL_ANSWER"] | None = None) -> dict[str, Any]:
    """Render Source's attributed agent input, preserving opaque content."""
    if message_type is None:
        message_type = "NEW_TASK" if trigger_turn else "MESSAGE"
    header = f"Message Type: {message_type}\nTask name: {recipient}\nSender: {author}\nPayload:\n"
    parts = ([{"type": "input_text", "text": header},
        {"type": "encrypted_content", "encrypted_content": encrypted_content}]
        if encrypted_content is not None else [{"type": "input_text", "text": header + content}])
    return {"type": "agent_message", "author": author, "recipient": recipient, "content": parts}


def admitted_response_items(message: LLMMessage, item: dict[str, Any]) -> list[dict[str, Any]]:
    facts = message.accepted_input
    goal_kind = (facts or {}).get("kind")
    user_goal = goal_kind in {"user.goal", "user.goal.omitted"}
    if not (message.is_user_input or user_goal) or facts is None or "order" not in facts or "model_item_id" not in facts:
        return [item]

    # Runtime and task context keep their exact text and role, outside the
    # actual accepted input. A heartbeat remains one original InputText.
    text_parts = message.user_text_parts()
    prefix_parts = text_parts[:-1] if len(text_parts) > 1 else []
    runtime = "".join(prefix_parts)
    body = text_parts[-1] if text_parts else ""
    prefix, suffix = runtime, ""
    content = item["content"]
    parts = [{"type": "input_text", "text": content}] if isinstance(content, str) else content
    if facts["single_text"]:
        start = facts["text_start"]
        end = start + facts["text_length"]
        prefix += body[:start]
        suffix = body[end:]
        parts = [{"type": "input_text", "text": body[start:end]}]
    elif prefix_parts:
        parts = parts[len(prefix_parts):]

    metadata: dict[str, Any] = {"turn_id": facts["turn_id"]}
    kinds = {"input_text": "user.text", "input_image": "user.image", "input_file": "user.file"}
    if all(part["type"] in kinds for part in parts):
        metadata["content_item_kinds"] = [kinds[part["type"]] for part in parts]
        if message.input_origin == "heartbeat" and facts["single_text"] and len(parts) == 1:
            metadata["content_item_kinds"] = ["user.heartbeat"]
        elif user_goal:
            metadata["content_item_kinds"] = [goal_kind]
    accepted = {"type": "message", "id": facts["model_item_id"], "role": "user", "content": parts,
        "internal_chat_message_metadata_passthrough": metadata}
    return [*([{"role": "user", "content": prefix}] if prefix else []), accepted,
        *([{"role": "user", "content": suffix}] if suffix else [])]


def prepare_content_item_kinds(items: list[dict[str, Any]], *, enabled: bool) -> list[dict[str, Any]]:
    if enabled:
        return items
    prepared = []
    for item in items:
        metadata = item.get("internal_chat_message_metadata_passthrough")
        if isinstance(metadata, dict) and (
            "content_item_kinds" in metadata or "content_item_metadata" in metadata
        ):
            item = dict(item)
            metadata = {
                key: value
                for key, value in metadata.items()
                if key not in {"content_item_kinds", "content_item_metadata"}
            }
            if metadata:
                item["internal_chat_message_metadata_passthrough"] = metadata
            else:
                item.pop("internal_chat_message_metadata_passthrough")
        prepared.append(item)
    return prepared


def prepare_third_party_response_items(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Apply Source's non-OpenAI item boundary without changing saved evidence."""
    prepared = []
    for item in items:
        item = dict(item)
        item.pop("internal_chat_message_metadata_passthrough", None)
        if item.get("type") not in {"reasoning", "compaction", "context_compaction"}:
            item.pop("encrypted_content", None)
        if item.get("type") == "function_call":
            item.pop("encrypted_function_args", None)
        prepared.append(item)
    return prepared


_FUNCTION_CALL_RESULT_RE = re.compile(
    r'^<function_call_result\s+status="(?P<status>[^"]+)"\s+call_id="(?P<call_id>[^"]*)">\n'
    r"(?P<output>.*)\n</function_call_result>\s*$",
    re.DOTALL,
)


def _responses_normalize_function_arguments(value: Any) -> str:
    if isinstance(value, str):
        try:
            parsed = json.loads(value or "{}")
        except (TypeError, json.JSONDecodeError):
            return str(value or "")
    else:
        parsed = value if value is not None else {}
    try:
        return json.dumps(
            parsed, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
    except (TypeError, ValueError):
        return str(value or "")


def _responses_function_call_input_item(tc: ToolCallEvent) -> dict[str, Any]:
    if tc.native_type == "tool_search_call":
        return {"type": "tool_search_call", "call_id": tc.id, "execution": "client", "arguments": deepcopy(tc.arguments)}
    item_id = tc.id if isinstance(tc.id, str) and tc.id.startswith("fc") else None
    return {
        "type": "function_call",
        **({"id": item_id} if item_id is not None else {}),
        "call_id": tc.id,
        "name": tc.native_name or tc.name,
        **({"namespace": tc.native_namespace} if tc.native_namespace else {}),
        **({"encrypted_function_args": list(tc.encrypted_function_args)} if tc.encrypted_function_args is not None else {}),
        "arguments": _responses_normalize_function_arguments(tc.arguments),
    }


def _responses_function_call_output_item(message: LLMMessage) -> dict[str, Any]:
    """Convert a tool message to a Responses function_call_output item.

    ContextBuilder keeps status in a provider-neutral XML wrapper for text-only
    providers. Responses has a native status field, so unwrap that local wrapper
    before sending the provider payload.
    """
    call_id = str(message.tool_call_id or "")
    if message.content_kind == "code_mode.notify":
        call_label = f" ({call_id})" if call_id else ""
        return {
            "type": "message",
            "role": "user",
            "content": [
                {
                    "type": "input_text",
                    "text": f"[code_mode notify{call_label}]\n{str(message.content or '')}",
                }
            ],
        }
    if message.tool_search_output is not None:
        return {"type": "tool_search_output", "call_id": call_id,
            "status": "completed", "execution": "client", "tools": deepcopy(message.tool_search_output)}
    if message.native_tool_output is not None:
        raw_out = deepcopy(message.native_tool_output)
        if isinstance(raw_out, list):
            from backend.llm.audio_preparation import prepare_output_content_items

            raw_out = prepare_output_content_items(raw_out)
        return {"type": "function_call_output", "call_id": call_id, "output": raw_out}
    if message.history_notes_output is not None:
        return {"type": "function_call_output", "call_id": call_id,
            "output": deepcopy(message.history_notes_output)}
    if message.code_mode_output is not None:
        raw_out = deepcopy(message.code_mode_output)
        if isinstance(raw_out, list):
            from backend.llm.audio_preparation import prepare_output_content_items

            raw_out = prepare_output_content_items(raw_out)
        return {"type": "function_call_output", "call_id": call_id, "output": raw_out}
    if message.mcp_output is not None:
        raw_out = deepcopy(message.mcp_output)
        if isinstance(raw_out, list):
            from backend.llm.audio_preparation import prepare_output_content_items

            raw_out = prepare_output_content_items(raw_out)
        return {"type": "function_call_output", "call_id": call_id, "output": raw_out}
    output = str(message.content or "")
    status = ""
    match = _FUNCTION_CALL_RESULT_RE.match(output)
    if match:
        wrapped_call_id = str(match.group("call_id") or "")
        if not call_id or wrapped_call_id == call_id:
            output = match.group("output")
            raw_status = str(match.group("status") or "").strip().lower()
            if raw_status == "completed":
                status = "completed"
            elif raw_status in {"error", "failed", "blocked", "incomplete"}:
                status = "incomplete"
            elif raw_status in {"in_progress", "completed", "incomplete"}:
                status = raw_status
    image_items: list[dict[str, Any]] = []
    for image in message.images:
        data = str(image.get("data") or "")
        if not data:
            continue
        media_type = str(image.get("media_type") or "image/png")
        image_items.append(
            {
                "type": "input_image",
                "image_url": f"data:{media_type};base64,{data}",
                "detail": image.get("detail") or "high",
            }
        )
    # Match Pi/Codex Responses encoding: text-only function results stay a
    # plain string. Structured content is reserved for multimodal results.
    # This matters for OpenAI-compatible gateways that accept the documented
    # string form but reject an array containing only ``input_text``.
    if image_items:
        output_items: list[dict[str, Any]] = []
        if output:
            output_items.append({"type": "input_text", "text": output})
        output_items.extend(image_items)
        wire_output: str | list[dict[str, Any]] = output_items
    else:
        wire_output = output
    payload: dict[str, Any] = {
        "type": "function_call_output",
        "call_id": None if (message.client_authored and not call_id and (message.name or "").strip()) else call_id,
        "output": wire_output,
    }
    if message.client_authored and not call_id and (message.name or "").strip():
        payload["name"] = message.name.strip()
    if status:
        payload["status"] = status
    return payload
