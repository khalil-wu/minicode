"""Project host-admitted input and tool results into Responses items."""
from __future__ import annotations

import base64
import binascii
from copy import deepcopy
import json
import hashlib
import logging
import re
from typing import Any, Literal, TYPE_CHECKING
from uuid import NAMESPACE_OID, UUID, uuid5

from backend.llm.annotated_content import set_annotated_content

if TYPE_CHECKING:
    from backend.llm.base import LLMMessage, ToolCallEvent

logger = logging.getLogger(__name__)


def response_prefix_namespace(client_metadata: dict[str, Any] | None) -> UUID:
    """Codex client.rs hashes prompt-only item identities within the thread."""
    client = client_metadata or {}
    return uuid5(NAMESPACE_OID, str(client.get("thread_id") or client.get("session_id") or ""))


def response_prefix_id(prefix: str, namespace: UUID, payload: bytes) -> str:
    digest = hashlib.sha1(namespace.bytes + payload).digest()
    return f"{prefix}_{UUID(bytes=digest[:16], version=5)}"


def base_instruction_response_item(text: str, namespace: UUID) -> dict[str, Any]:
    return {"type": "message", "id": response_prefix_id("msg", namespace, text.encode()),
        "role": "developer", "content": [{"type": "input_text", "text": text}],
        "internal_chat_message_metadata_passthrough": {"content_item_kinds": ["model.base_instructions"]}}


def prepare_content_item_metadata(items: list[dict[str, Any]], *, lite: bool) -> list[dict[str, Any]]:
    """Only Responses Lite accepts content attribution; retain other metadata."""
    if lite:
        return items
    prepared = []
    for item in items:
        metadata = item.get("internal_chat_message_metadata_passthrough")
        if isinstance(metadata, dict) and "content_item_metadata" in metadata:
            item = dict(item)
            metadata = {key: value for key, value in metadata.items() if key != "content_item_metadata"}
            if metadata:
                item["internal_chat_message_metadata_passthrough"] = metadata
            else:
                item.pop("internal_chat_message_metadata_passthrough")
        prepared.append(item)
    return prepared

MAX_PROMPT_IMAGE_INPUT_BYTES = 1024 * 1024 * 1024
IMAGE_PROCESSING_ERROR_PLACEHOLDER = (
    "image content omitted because it could not be processed"
)
IMAGE_TOO_LARGE_PLACEHOLDER = (
    "image content omitted because it exceeded the supported size limit; use a smaller image"
)
UNSUPPORTED_LOW_DETAIL_PLACEHOLDER = (
    "image content omitted because detail 'low' is not supported; use 'high', 'original', or 'auto'"
)
REMOTE_IMAGE_URL_PLACEHOLDER = (
    "image content omitted because remote image URLs are not supported"
)


def prepare_output_image_item(item: dict[str, Any]) -> dict[str, Any]:
    """Prepare one inline ``input_image`` tool output item per ``codex-rs/core/src/image_preparation.rs``."""
    if not isinstance(item, dict) or item.get("type") != "input_image" or "image_url" not in item:
        return item
    image_url = item.get("image_url")
    if not isinstance(image_url, str) or not image_url.strip():
        logger.warning("Failed to prepare tool output image: missing image_url")
        return {"type": "input_text", "text": IMAGE_PROCESSING_ERROR_PLACEHOLDER}
    scheme = image_url.partition(":")[0].lower() if ":" in image_url else ""
    if scheme in {"http", "https"}:
        logger.warning("Failed to prepare tool output image: remote image URLs are not supported")
        return {"type": "input_text", "text": REMOTE_IMAGE_URL_PLACEHOLDER}
    if scheme != "data":
        return item
    raw_detail = str(item.get("detail") or "").strip().lower()
    if raw_detail == "low":
        logger.warning("Failed to prepare tool output image: detail 'low' is not supported")
        return {"type": "input_text", "text": UNSUPPORTED_LOW_DETAIL_PLACEHOLDER}
    effective_detail = "original" if raw_detail == "original" else "high"
    rest = image_url[5:]
    if "," not in rest:
        logger.warning("Failed to prepare tool output image: missing comma separator")
        return {"type": "input_text", "text": IMAGE_PROCESSING_ERROR_PLACEHOLDER}
    metadata, payload = rest.split(",", 1)
    if not any(part.strip().lower() == "base64" for part in metadata.split(";")[1:]):
        logger.warning("Failed to prepare tool output image: only base64 data URLs are supported")
        return {"type": "input_text", "text": IMAGE_PROCESSING_ERROR_PLACEHOLDER}
    if len(payload) > MAX_PROMPT_IMAGE_INPUT_BYTES:
        logger.warning("Failed to prepare tool output image: base64 payload exceeds size limit")
        return {"type": "input_text", "text": IMAGE_TOO_LARGE_PLACEHOLDER}
    try:
        decoded = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError):
        logger.warning("Failed to prepare tool output image: invalid base64 payload")
        return {"type": "input_text", "text": IMAGE_PROCESSING_ERROR_PLACEHOLDER}
    if not decoded:
        logger.warning("Failed to prepare tool output image: empty image payload")
        return {"type": "input_text", "text": IMAGE_PROCESSING_ERROR_PLACEHOLDER}
    if len(decoded) > MAX_PROMPT_IMAGE_INPUT_BYTES:
        logger.warning("Failed to prepare tool output image: decoded image exceeds size limit")
        return {"type": "input_text", "text": IMAGE_TOO_LARGE_PLACEHOLDER}
    from backend.tools.view_image import prepare_image_for_prompt

    try:
        prepared = prepare_image_for_prompt(decoded, detail=effective_detail)
    except ValueError:
        logger.warning("Failed to prepare tool output image: image could not be decoded")
        return {"type": "input_text", "text": IMAGE_PROCESSING_ERROR_PLACEHOLDER}
    encoded = base64.b64encode(prepared.bytes).decode("ascii")
    return {
        **item,
        "image_url": f"data:{prepared.media_type};base64,{encoded}",
        "detail": effective_detail,
    }


def prepare_output_image_items(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Prepare inline ``input_image`` items in-order, degrading failures to reference placeholders."""
    return [prepare_output_image_item(item) for item in items]



UNSUPPORTED_AUDIO_INPUT_PLACEHOLDER = (
    "audio content omitted because you do not support audio input"
)


def strip_audio_when_unsupported(
    items: list[dict[str, Any]], *, input_modalities: tuple[str, ...]
) -> list[dict[str, Any]]:
    """Project declared unsupported audio per Source context_manager/normalize.rs.

    Unknown local declarations stay unknown. Only affected request items are
    copied; canonical history and ordinary strings retain their original body.
    """
    if not input_modalities or "audio" in input_modalities:
        return items
    projected: list[dict[str, Any]] = []
    for item in items:
        item_type = item.get("type")
        key = "content" if item_type == "message" else "output" if item_type in {
            "function_call_output", "custom_tool_call_output"
        } else None
        parts = item.get(key) if key is not None else None
        audio_positions = [index for index, part in enumerate(parts)
            if isinstance(part, dict) and part.get("type") == "input_audio"] if isinstance(parts, list) else []
        if not audio_positions:
            projected.append(item)
            continue
        content = deepcopy(parts)
        for index in audio_positions:
            content[index] = {"type": "input_text", "text": UNSUPPORTED_AUDIO_INPUT_PLACEHOLDER}
        updated = {**item, key: content}
        if item_type == "message":
            # Source replaces AnnotatedContent, including kind and harness provenance.
            raw_metadata = item.get("internal_chat_message_metadata_passthrough")
            metadata = deepcopy(raw_metadata) if isinstance(raw_metadata, dict) else {}
            old_kinds = metadata.get("content_item_kinds") or []
            old_sources = metadata.get("content_item_metadata") or []
            kinds = [old_kinds[index] if index < len(old_kinds) else "unknown"
                for index in range(len(parts))]
            sources = [old_sources[index] if index < len(old_sources) else
                {"provenance": {"type": "unknown"}} for index in range(len(parts))]
            for index in audio_positions:
                kinds[index] = "audio.unsupported"
                sources[index] = {"provenance": {"type": "harness", "hook": False}}
            metadata["content_item_kinds"] = kinds
            metadata["content_item_metadata"] = sources
            updated["internal_chat_message_metadata_passthrough"] = metadata
        projected.append(updated)
    return projected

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


def message_response_item(message: LLMMessage, item: dict[str, Any]) -> dict[str, Any]:
    """Project one contextual message without granting user admission identity."""
    message._validate_annotated_content()
    content = item["content"]
    parts = [{"type": "input_text", "text": content}] if isinstance(content, str) else content
    item = {"type": "message", **item, "content": parts}
    if message.annotated_content is None:
        metadata = deepcopy(message.message_metadata)
        content_metadata = deepcopy(message.content_metadata)
        # Session::assign_missing_response_item_id gives contextual inputs
        # their own durable item ID, separate from per-part attribution.
        item_id = content_metadata.pop("model_item_id", None)
        if isinstance(item_id, str) and item_id:
            item["id"] = item_id
        if len(parts) == 1 and parts[0].get("type") == "input_text":
            if message.content_kind or (message.role == "developer" and content_metadata):
                metadata["content_item_kinds"] = [message.content_kind]
            if content_metadata:
                metadata["content_item_metadata"] = [content_metadata]
        if metadata:
            item["internal_chat_message_metadata_passthrough"] = metadata
        return item
    metadata = deepcopy(message.message_metadata)
    if metadata:
        item["internal_chat_message_metadata_passthrough"] = metadata
    if message.annotated_content is not None:
        set_annotated_content(item, message.annotated_content)
    return item


def admitted_response_items(message: LLMMessage, item: dict[str, Any]) -> list[dict[str, Any]]:
    # ResponseInputItem::Message and ResponseItem::Message both serialize
    # content as Vec<ContentItem>, including synthesized and legacy input.
    # Contextual fragments retain attribution explicitly supplied by their
    # producer. This projection grants no admission identity.
    content = item["content"]
    parts = [{"type": "input_text", "text": content}] if isinstance(content, str) else content
    item = {"type": "message", **item, "content": parts}
    facts = message.accepted_input
    goal_kind = (facts or {}).get("kind")
    user_goal = goal_kind in {"user.goal", "user.goal.omitted"}
    if not (message.is_user_input or user_goal) or facts is None or "order" not in facts or "model_item_id" not in facts:
        return [message_response_item(message, item)]

    # Runtime and task context keep their exact text and role, outside the
    # actual accepted input. A heartbeat remains one original InputText.
    text_parts = message.user_text_parts()
    prefix_parts = text_parts[:-1] if len(text_parts) > 1 else []
    runtime = "".join(prefix_parts)
    body = text_parts[-1] if text_parts else ""
    prefix, suffix = runtime, ""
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
    return [*([{"type": "message", "role": "user", "content": [{"type": "input_text", "text": prefix}]}] if prefix else []), accepted,
        *([{"type": "message", "role": "user", "content": [{"type": "input_text", "text": suffix}]}] if suffix else [])]


def pop_content_token_count(message: dict[str, Any]) -> int | None:
    """Consume producer-only telemetry from a detached Responses message."""
    metadata = message.get("internal_chat_message_metadata_passthrough")
    if not isinstance(metadata, dict):
        return None
    count = metadata.pop("content_token_count", None)
    if message.get("role") == "assistant" and type(count) is int and 0 <= count < (1 << 64):
        return count
    return None


def prepare_content_item_kinds(items: list[dict[str, Any]], *, enabled: bool) -> list[dict[str, Any]]:
    # Older saved responses can still carry producer-only token counts.
    omitted = {"content_token_count"}
    if not enabled:
        omitted.update(("content_item_kinds", "content_item_metadata"))
    prepared = []
    for item in items:
        metadata = item.get("internal_chat_message_metadata_passthrough")
        if isinstance(metadata, dict) and not omitted.isdisjoint(metadata):
            item = dict(item)
            metadata = {key: value for key, value in metadata.items() if key not in omitted}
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


# Codex 60f8337 core/src/context_manager/normalize.rs:19–188. Prompt-only
# output IDs use the source item ID, not the tool invocation's call_id.
_SYNTHETIC_OUTPUT_ID_NAMESPACE = UUID("90d38d3e-6a5b-4d52-bfe2-2f1e634bfac4")
_OUTPUT_FOR_CALL = {
    "function_call": "function_call_output",
    "local_shell_call": "function_call_output",
    "custom_tool_call": "custom_tool_call_output",
    "tool_search_call": "tool_search_output",
}


def _missing_tool_output(call: dict[str, Any]) -> dict[str, Any]:
    kind = _OUTPUT_FOR_CALL[call["type"]]
    output = {"type": kind, "call_id": call["call_id"]}
    if kind == "tool_search_output":
        prefix = "tso"
        output.update(status="completed", execution="client", tools=[])
    else:
        prefix = "ctco" if kind == "custom_tool_call_output" else "fco"
        output["output"] = "aborted"
    if source_id := call.get("id"):
        suffix = uuid5(_SYNTHETIC_OUTPUT_ID_NAMESPACE, f"{prefix}:{source_id}")
        output["id"] = f"{prefix}_{suffix}"
    return output


def normalize_compacted_tool_pairs(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Pair retained calls across the complete prompt without editing the saved window."""
    # A result can be in the live suffix, or in a different checkpoint. As in
    # ContextManager::normalize_history, collect both indexes before inserting
    # anything. Shell item IDs never substitute for a missing call_id.
    calls, outputs = set(), set()
    for item in items:
        call_id = item.get("call_id")
        if not isinstance(call_id, str):
            continue
        kind = item.get("type")
        if kind in _OUTPUT_FOR_CALL:
            calls.add((_OUTPUT_FOR_CALL[kind], call_id))
        elif kind in _OUTPUT_FOR_CALL.values():
            outputs.add((kind, call_id))
    if calls == outputs:
        return items

    missing, orphans = calls - outputs, outputs - calls
    normalized = []
    for item in items:
        call_id = item.get("call_id")
        kind = item.get("type")
        if not isinstance(call_id, str):
            normalized.append(item)
            continue
        if (kind, call_id) in orphans and not (kind == "tool_search_output" and item.get("execution") == "server"):
            continue
        normalized.append(item)
        if (_OUTPUT_FOR_CALL.get(kind), call_id) in missing:
            normalized.append(_missing_tool_output(item))
    return normalized


def insert_missing_tool_output(items: list[dict[str, Any]], call_id: str, *, search: bool, custom: bool = False) -> bool:
    """Replace a history repair marker on the wire, next to its source call."""
    expected = "tool_search_output" if search else "custom_tool_call_output" if custom else "function_call_output"
    for index in range(len(items) - 1, -1, -1):
        call = items[index]
        if call.get("call_id") != call_id or _OUTPUT_FOR_CALL.get(call.get("type")) != expected:
            continue
        items.insert(index + 1, _missing_tool_output(call))
        return True
    return False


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
    is_standalone_named = (
        not call_id
        and bool((message.name or "").strip())
        and (
            message.client_authored
            or message.content_kind in {"turn.tool_output", "additional_context.tool_output"}
        )
    )
    if message.native_tool_output is not None:
        raw_out = deepcopy(message.native_tool_output)
        if isinstance(raw_out, list):
            from backend.llm.audio_preparation import prepare_output_content_items

            raw_out = prepare_output_image_items(prepare_output_content_items(raw_out))
        payload: dict[str, Any] = {
            "type": "function_call_output",
            "call_id": None if is_standalone_named else call_id,
            "output": raw_out,
        }
        if is_standalone_named:
            payload["name"] = message.name.strip()
        return payload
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
    payload = {
        "type": "function_call_output",
        "call_id": None if is_standalone_named else call_id,
        "output": wire_output,
    }
    if is_standalone_named:
        payload["name"] = message.name.strip()
    if status:
        payload["status"] = status
    return payload
