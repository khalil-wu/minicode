"""Helpers for formatting and parsing LLM-based context compaction."""

from __future__ import annotations

import json
from collections import Counter
from copy import deepcopy
from dataclasses import asdict, dataclass, replace
from typing import TYPE_CHECKING, Any, Literal

from backend.llm.base import LLMMessage, ToolCallEvent, estimate_text_tokens
from backend.memory.text_utils import truncate_middle_tokens
from backend.llm.native_compaction import native_compaction_windows
from backend.llm.responses_metadata import is_targeted_continuation

if TYPE_CHECKING:
    from backend.agent.context_window import ContextWindowState


@dataclass(frozen=True)
class CompactionOutput:
    summary: str


CompactionReason = Literal["user_requested", "context_limit", "model_downshift", "comp_hash_changed"]
CompactionPhase = Literal["standalone_turn", "pre_turn", "mid_turn", "post_turn"]


@dataclass(frozen=True)
class CompactionTurnMetadata:
    """responses_metadata.rs dispatch facts; outcomes belong to analytics."""

    trigger: Literal["manual", "auto"]
    reason: CompactionReason
    implementation: Literal["responses", "responses_compaction_v2"]
    phase: CompactionPhase
    strategy: Literal["memento", "prefix_compaction"] = "memento"

    def request_metadata(self, metadata: dict[str, Any] | None, *, window: ContextWindowState) -> dict[str, Any]:
        request = dict(metadata or {})
        source = dict(request.get("_source_responses_metadata") or {})
        # A standalone or inline compact request describes its input window.
        # An explicitly captured window already belongs to the caller.
        if "window_id" not in source and (thread_id := source.get("thread_id")):
            source.update(window.responses_metadata(thread_id))
        # Only the pending user request can consume a reviewed block.
        # Preserve legacy timestamps and the original turn's private copy.
        if is_targeted_continuation(source.get("misalignment_override")):
            source.pop("misalignment_override")
        source["request_kind"] = "compaction"
        source["compaction"] = asdict(self)
        if self.implementation == "responses":
            # session.rs local compaction has no finalized request inventory.
            source.pop("tool_namespaces_info", None)
        request["_source_responses_metadata"] = source
        return request


COMPACTION_USER_INPUT_MAX_TOKENS = 20_000


def trim_compaction_input(messages: list[LLMMessage]) -> list[LLMMessage]:
    """Remove the oldest item and its paired call or output from a retry.

    Codex 37103d7f, context_manager/history.rs::remove_first_item and
    normalize.rs::remove_corresponding_for. MiniCode stores a parallel call
    batch in one assistant message, including its native replay data.
    """
    # Legacy search results have no typed payload and still pair by ID.
    typed_search_ids = {item.tool_call_id for item in messages if item.tool_search_output is not None}

    def call_key(call: ToolCallEvent) -> tuple[str, bool]:
        return call.id, call.native_type == "tool_search_call" and call.id in typed_search_ids

    def output_key(item: LLMMessage) -> tuple[str, bool]:
        return item.tool_call_id or "", item.tool_search_output is not None

    first, *remaining = messages
    consumed = None
    if first.role == "tool" and first.tool_call_id and first.content_kind != "code_mode.notify":
        consumed = output_key(first)
        for index, item in enumerate(remaining):
            if any(call_key(call) == consumed for call in item.tool_calls or ()):
                first = remaining.pop(index)
                break

    # A function and a custom call in this batch can share an ID.
    pending = Counter(call_key(call) for call in first.tool_calls or () if call.id)
    if consumed is not None:
        pending[consumed] -= 1
    if not pending:
        return remaining
    retained = []
    for item in remaining:
        if item.role == "tool" and item.content_kind != "code_mode.notify" and pending[output_key(item)] > 0:
            pending[output_key(item)] -= 1
        else:
            retained.append(item)
    return retained


def active_input_context(world_state: dict[str, Any], messages: list[LLMMessage]) -> list[LLMMessage]:
    """Recover delivered source items in their original history order by durable ID."""
    section = world_state.get("additional_context")
    if not isinstance(section, dict):
        return []
    active = {pair[1] for pair in section.values()
        if isinstance(pair, list) and len(pair) == 2 and isinstance(pair[1], str)}
    restored = []
    for message in messages:
        if not active:
            break
        if message.content_kind == "additional_context.tool_output" and message.provider_items:
            item_id = message.provider_items[0].get("id")
        else:
            item_id = message.content_metadata.get("model_item_id")
        if item_id in active:
            active.remove(item_id)
            restored.append(deepcopy(message))
            continue
        # A native checkpoint stores its retained visible items alongside
        # the opaque output. Keep the checkpoint itself in its native owner.
        for window in native_compaction_windows(message):
            from backend.llm.compaction_v2 import _window_item_sequences

            for item, seq in zip(window["output"], _window_item_sequences(window), strict=True):
                item_id = item.get("id")
                if item_id not in active:
                    continue
                active.remove(item_id)
                if item["type"] == "function_call_output":
                    restored.append(LLMMessage("tool", item["output"], name=item["name"],
                        content_kind="additional_context.tool_output", provider_items=[deepcopy(item)],
                        content_metadata={"additional_context_tool_output": True},
                        timestamp_ms=seq, private_model_only=True))
                elif item["type"] == "message":
                    meta = item["internal_chat_message_metadata_passthrough"]
                    restored.append(LLMMessage(item["role"], item["content"][0]["text"],
                        content_kind=meta["content_item_kinds"][0], timestamp_ms=seq, private_model_only=True,
                        content_metadata={**deepcopy(meta["content_item_metadata"][0]), "model_item_id": item_id}))
    return restored


def restore_native_input_context(window: dict[str, Any], active: list[LLMMessage]) -> None:
    """Refresh shortened items in place and insert missing context before the last user or checkpoint."""
    from backend.llm.compaction_v2 import _is_retained_client_tool_output_item, _window_item_sequences
    from backend.llm.responses_input import message_response_item

    if not active:
        return
    retained = window["output"]
    sequences = _window_item_sequences(window)
    by_id = {item["id"]: i for i, item in enumerate(retained) if item.get("id")}
    missing, times, context_ids = [], [], []
    for message in active:
        item = (message.provider_items[0] if message.role == "tool" else
            message_response_item(message, {"role": message.role, "content": message.content}))
        context_ids.append(item["id"])
        index = by_id.get(item["id"])
        if index is not None:
            retained[index] = item
        else:
            missing.append(item)
            times.append(message.timestamp_ms)
    # This ownership stays on the local window. The Responses API receives
    # only the items and must never infer a client submission from their role.
    window["additional_context_item_ids"] = context_ids
    if not missing:
        return
    position = len(retained)
    for index in range(len(retained) - 1, -1, -1):
        item = retained[index]
        if item.get("id") in context_ids:
            continue
        if item.get("role") == "user" or item["type"] == "agent_message" or _is_retained_client_tool_output_item(item):
            position = index
            break
        if position == len(retained) and item["type"] in {"compaction", "context_compaction"}:
            position = index
    retained[position:position] = missing
    sequences[position:position] = times
    window["item_sequences"] = sequences


def retain_user_inputs(messages: list[LLMMessage], max_tokens: int) -> list[LLMMessage]:
    """Retain recent admitted user text independently of a generated summary.

    Media ownership is retained separately by ContextBuilder; these copies
    contain text and source timestamps, never duplicate native attachments.
    The caller has already removed trusted runtime wrappers.
    """
    remaining = max_tokens
    retained: list[LLMMessage] = []
    for message in reversed(messages):
        if remaining <= 0:
            break
        if not message.is_user_input or not message.content:
            continue
        content = truncate_middle_tokens(message.content, remaining)
        # Local compaction keeps a bounded text copy. Replaying the original
        # provider body here would restore the dropped text and attachments.
        retained.append(replace(message, content=content, images=[], documents=[], attachment_refs=[], runtime_context="",
            provider_items=[] if message.input_origin == "supplied_history" else message.provider_items))
        if estimate_text_tokens(message.content) > remaining:
            break
        remaining -= estimate_text_tokens(content)
    retained.reverse()
    return retained


def format_compaction_history(messages: list[LLMMessage]) -> str:
    """Serialize the admitted history without applying another output budget."""
    if any(native_compaction_windows(message) for message in messages):
        raise ValueError("An encrypted compaction window cannot be rewritten as a text summary")
    tool_names = {
        call.id: call.name
        for message in messages
        for call in message.tool_calls or []
    }
    parts: list[str] = []
    for message in messages:
        if message.role == "user":
            if message.input_origin == "agent" and message.provider_items:
                for item in message.provider_items:
                    if item["type"] != "agent_message":
                        continue
                    content = "\n".join(replace(message, provider_items=[item]).user_text_parts())
                    if content:
                        identity = json.dumps({"author": item["author"], "recipient": item["recipient"]},
                            ensure_ascii=False, separators=(",", ":"))
                        parts.append(f"[Agent input] {identity}: {content}")
            else:
                content = "".join(message.user_text_parts())
                if content:
                    parts.append(f"[User]: {content}")
        elif message.role == "developer" and message.content_kind == "hooks.additional_context":
            content = str(message.content or "")
            if content:
                identity = json.dumps({
                    "content_kind": message.content_kind,
                    "metadata": message.content_metadata,
                }, ensure_ascii=False, separators=(",", ":"))
                parts.append(f"[Developer context] {identity}: {content}")
        elif message.role == "assistant":
            content = str(message.content or "")
            if content:
                parts.append(f"[Assistant]: {content}")
            if message.tool_calls:
                calls: list[str] = []
                for call in message.tool_calls:
                    args = ", ".join(
                        f"{key}={json.dumps(value, ensure_ascii=False, separators=(',', ':'))}"
                        for key, value in call.arguments.items()
                    )
                    calls.append(f"{call.name}({args}) [call_id={json.dumps(call.id)}]")
                parts.append(f"[Assistant tool calls]: {'; '.join(calls)}")
        elif message.role == "tool":
            content = str(message.content or "")
            identity = json.dumps({
                "call_id": message.tool_call_id,
                "name": message.name or tool_names.get(message.tool_call_id),
                "is_error": message.is_error,
            }, ensure_ascii=False, separators=(",", ":"))
            parts.append(f"[Tool result] {identity}: {content}")
        if message.attachment_refs:
            parts.append("[Attachments; originals available through read_artifact]: " + json.dumps(
                message.attachment_refs, ensure_ascii=False, separators=(",", ":"),
            ))
    return "\n\n".join(parts)


def parse_compaction_output(
    output: str,
) -> CompactionOutput:
    summary = str(output or "")
    if not summary.strip():
        raise ValueError("Compaction output is empty")
    return CompactionOutput(summary=summary)
