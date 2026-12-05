"""Projection of provider events that do not own retry or terminal policy."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Callable, Sequence
from dataclasses import dataclass
import math
import time
from typing import Any

from backend.agent.message import (
    _MAX_EVENT_COLLECTION_ITEMS,
    _MAX_EVENT_JSON_DEPTH,
    _MAX_EVENT_JSON_NODES,
    _MAX_EVENT_JSON_STRING_CHARS,
    AgentEvent,
)
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.agent.tool_events import tool_call_pending_event
from backend.llm.base import StreamEvent, StreamEventType, ToolCallEvent, ToolCallStartEvent
from backend.tools.apply_patch_parser import ApplyPatchArgumentDiffConsumer, ApplyPatchError


def _apply_patch_streaming_enabled(tool_context: Any | None) -> bool:
    """Return True when Feature::ApplyPatchStreamingEvents is enabled on tool_context."""
    if tool_context is None:
        return False
    run_ctx = getattr(tool_context, "run_context", None)
    for cfg in (
        getattr(getattr(run_ctx, "model_execution", None), "config", None),
        getattr(getattr(tool_context, "model_execution", None), "config", None),
        getattr(tool_context, "config", None),
    ):
        flags = getattr(cfg, "feature_flags", None)
        if flags is not None and callable(getattr(flags, "enabled", None)):
            return bool(flags.enabled("apply_patch_streaming_events", False))
    flags = getattr(tool_context, "feature_flags", None)
    if flags is not None and callable(getattr(flags, "enabled", None)):
        return bool(flags.enabled("apply_patch_streaming_events", False))
    return False


_MAX_BRIDGE_KEY_CHARS = 1_024
_MAX_BRIDGE_DICT_ITEMS = 1_024
_BRIDGE_OMITTED_MARKER = "...[omitted in bridge event]"


def _truncate_bridge_string(value: str, max_chars: int) -> str:
    if max_chars <= 0:
        return ""
    if len(value) <= max_chars:
        return value
    tentative_keep = max(0, max_chars - len(f"... [truncated {len(value)} chars in bridge event]"))
    marker = f"... [truncated {len(value) - tentative_keep} chars in bridge event]"
    if len(marker) > max_chars:
        ellipsis = "..."
        if max_chars <= len(ellipsis):
            return value[:max_chars]
        return value[: max_chars - len(ellipsis)] + ellipsis
    keep = max(0, max_chars - len(marker))
    return value[:keep] + marker


def _measure_json_footprint(
    value: Any,
    *,
    max_nodes: int,
    max_depth: int,
    max_string_characters: int,
    max_collection_items: int,
    initial_depth: int = 0,
) -> tuple[bool, int, int]:
    """Return ``(fits, nodes_used, string_chars_used)`` without mutating ``value``."""
    pending: list[tuple[Any, int]] = [(value, initial_depth)]
    nodes = 0
    chars = 0
    while pending:
        current, depth = pending.pop()
        nodes += 1
        if nodes > max_nodes or depth > max_depth:
            return False, nodes, chars
        if isinstance(current, str):
            chars += len(current)
            if chars > max_string_characters:
                return False, nodes, chars
            continue
        if current is None or isinstance(current, bool):
            continue
        if isinstance(current, int) and not isinstance(current, bool):
            continue
        if isinstance(current, float):
            if not math.isfinite(current):
                return False, nodes, chars
            continue
        if isinstance(current, list):
            if len(current) > max_collection_items:
                return False, nodes, chars
            pending.extend((item, depth + 1) for item in current)
            continue
        if not isinstance(current, dict):
            return False, nodes, chars
        if len(current) > _MAX_BRIDGE_DICT_ITEMS:
            return False, nodes, chars
        for key, item in current.items():
            if not isinstance(key, str) or not key or len(key) > _MAX_BRIDGE_KEY_CHARS:
                return False, nodes, chars
            chars += len(key)
            if chars > max_string_characters:
                return False, nodes, chars
            pending.append((item, depth + 1))
    return True, nodes, chars


def _waterfill_budgets(wants: list[int], total_budget: int) -> list[int]:
    if not wants or total_budget <= 0:
        return [0] * len(wants)
    allocations = [0] * len(wants)
    remaining = total_budget
    order = sorted(range(len(wants)), key=lambda idx: wants[idx])
    for pos, idx in enumerate(order):
        left = len(order) - pos
        fair_share = remaining // left
        give = min(wants[idx], fair_share)
        allocations[idx] = give
        remaining -= give
    return allocations


def _project_bounded_value(
    value: Any,
    *,
    depth: int,
    max_depth: int,
    nodes_budget: list[int],
    chars_budget: list[int],
    max_collection_items: int,
) -> Any:
    nodes_budget[0] -= 1
    if isinstance(value, str):
        allowed = min(chars_budget[0], len(value))
        bounded = _truncate_bridge_string(value, allowed)
        chars_budget[0] = max(0, chars_budget[0] - len(bounded))
        return bounded
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if depth >= max_depth or nodes_budget[0] <= 0:
        marker = _truncate_bridge_string(_BRIDGE_OMITTED_MARKER, chars_budget[0])
        chars_budget[0] = max(0, chars_budget[0] - len(marker))
        return marker
    if isinstance(value, (list, tuple)):
        items = list(value)
        cap = min(max_collection_items, nodes_budget[0], len(items))
        projected: list[Any] = []
        reserve = max(0, cap)
        nodes_budget[0] -= reserve
        item_wants = [
            _measure_json_footprint(
                item,
                max_nodes=max(1, nodes_budget[0] + 1),
                max_depth=max_depth,
                max_string_characters=max(1, chars_budget[0]),
                max_collection_items=max_collection_items,
                initial_depth=depth + 1,
            )[2]
            for item in items[:cap]
        ]
        # Pass back reserved per-item node slot as we iterate
        shares = _waterfill_budgets(item_wants, chars_budget[0])
        total_given = 0
        for idx, item in enumerate(items[:cap]):
            nodes_budget[0] += 1
            item_chars = [shares[idx]]
            if item_wants[idx] <= shares[idx]:
                item_chars = [max(shares[idx], min(chars_budget[0] - total_given, item_wants[idx]))]
            out = _project_bounded_value(
                item,
                depth=depth + 1,
                max_depth=max_depth,
                nodes_budget=nodes_budget,
                chars_budget=item_chars,
                max_collection_items=max_collection_items,
            )
            spent = (shares[idx] if item_wants[idx] > shares[idx] else max(shares[idx], min(chars_budget[0] - total_given, item_wants[idx]))) - item_chars[0]
            total_given += max(0, spent)
            projected.append(out)
        chars_budget[0] = max(0, chars_budget[0] - total_given)
        return projected
    if isinstance(value, dict):
        entries: list[tuple[str, Any]] = []
        seen_keys: set[str] = set()
        for raw_key, item in value.items():
            key = str(raw_key or "")[:_MAX_BRIDGE_KEY_CHARS]
            if not key or key in seen_keys:
                continue
            seen_keys.add(key)
            entries.append((key, item))
            if len(entries) >= _MAX_BRIDGE_DICT_ITEMS:
                break
        cap = min(len(entries), nodes_budget[0])
        selected: list[tuple[str, Any]] = []
        for key, item in entries[:cap]:
            if len(key) > chars_budget[0]:
                break
            chars_budget[0] -= len(key)
            selected.append((key, item))
        if not selected:
            return {}
        nodes_budget[0] -= len(selected)
        wants = [
            _measure_json_footprint(
                item,
                max_nodes=max(1, nodes_budget[0] + 1),
                max_depth=max_depth,
                max_string_characters=max(1, chars_budget[0]),
                max_collection_items=max_collection_items,
                initial_depth=depth + 1,
            )[2]
            for _, item in selected
        ]
        # Give each selected scalar/subtree a fair share without starving smaller fields
        per_field = _waterfill_budgets([max(w, 1) for w in wants], chars_budget[0])
        projected_dict: dict[str, Any] = {}
        total_used = 0
        for idx, (key, item) in enumerate(selected):
            nodes_budget[0] += 1
            remaining_overall = max(0, chars_budget[0] - total_used)
            alloc = min(remaining_overall, max(per_field[idx], 0))
            field_chars = [alloc]
            projected_dict[key] = _project_bounded_value(
                item,
                depth=depth + 1,
                max_depth=max_depth,
                nodes_budget=nodes_budget,
                chars_budget=field_chars,
                max_collection_items=max_collection_items,
            )
            total_used += alloc - field_chars[0]
        chars_budget[0] = max(0, chars_budget[0] - total_used)
        return projected_dict
    fallback = _truncate_bridge_string(str(value), chars_budget[0])
    chars_budget[0] = max(0, chars_budget[0] - len(fallback))
    return fallback


def bound_stream_event_data(
    value: dict[str, Any],
    *,
    max_nodes: int = _MAX_EVENT_JSON_NODES,
    max_depth: int = _MAX_EVENT_JSON_DEPTH,
    max_string_characters: int = _MAX_EVENT_JSON_STRING_CHARS,
    max_collection_items: int = _MAX_EVENT_COLLECTION_ITEMS,
) -> dict[str, Any]:
    """Return a JSON-compatible copy of ``value`` guaranteed to satisfy stream_event limits."""
    fits, _, _ = _measure_json_footprint(
        value,
        max_nodes=max_nodes,
        max_depth=max_depth,
        max_string_characters=max_string_characters,
        max_collection_items=max_collection_items,
        initial_depth=0,
    )
    if fits:
        return dict(value)
    nodes_budget = [max(1, max_nodes)]
    chars_budget = [max(0, max_string_characters)]
    bounded = _project_bounded_value(
        value,
        depth=0,
        max_depth=max_depth,
        nodes_budget=nodes_budget,
        chars_budget=chars_budget,
        max_collection_items=max_collection_items,
    )
    return bounded if isinstance(bounded, dict) else {}


def _bounded_bridge_tool_calls(
    tool_calls: Sequence[ToolCallEvent],
    *,
    max_nodes: int = _MAX_EVENT_JSON_NODES,
    max_depth: int = _MAX_EVENT_JSON_DEPTH,
    max_string_characters: int = _MAX_EVENT_JSON_STRING_CHARS,
    max_collection_items: int = _MAX_EVENT_COLLECTION_ITEMS,
) -> list[dict[str, Any]]:
    """Build bounded metadata records for ``tool_only_assistant`` without altering live calls."""
    valid_calls = [tc for tc in tool_calls if str(tc.id or "").strip()]
    max_calls = min(max_collection_items, max(0, (max_nodes - 2) // 4))
    retained = valid_calls[:max_calls]
    if not retained:
        return []

    raw_payload = [
        {
            "id": str(tc.id or ""),
            "name": str(tc.name or ""),
            "arguments": dict(tc.arguments or {}),
        }
        for tc in retained
    ]
    fits, _, _ = _measure_json_footprint(
        {"tool_calls": raw_payload},
        max_nodes=max_nodes,
        max_depth=max_depth,
        max_string_characters=max_string_characters,
        max_collection_items=max_collection_items,
        initial_depth=0,
    )
    if fits:
        return raw_payload

    # Overhead: root dict (1 node, "tool_calls"=10 chars) + list (1 node) +
    # per call: call dict (1) + id (1) + name (1) + key chars ("id"+"name"+"arguments"=15).
    fixed_nodes = 2 + 3 * len(retained)
    nodes_remaining = max(len(retained), max_nodes - fixed_nodes)
    chars_remaining = max(0, max_string_characters - 10 - (15 * len(retained)))

    headers: list[tuple[str, str]] = []
    for tc in retained:
        cid = _truncate_bridge_string(str(tc.id or ""), min(_MAX_BRIDGE_KEY_CHARS, chars_remaining))
        chars_remaining = max(0, chars_remaining - len(cid))
        cname = _truncate_bridge_string(str(tc.name or ""), min(_MAX_BRIDGE_KEY_CHARS, chars_remaining))
        chars_remaining = max(0, chars_remaining - len(cname))
        headers.append((cid, cname))

    footprints = [
        _measure_json_footprint(
            dict(tc.arguments or {}),
            max_nodes=max_nodes,
            max_depth=max(0, max_depth - 3),
            max_string_characters=max_string_characters,
            max_collection_items=max_collection_items,
            initial_depth=0,
        )
        for tc in retained
    ]
    char_shares = _waterfill_budgets([max(fp[2], 1) for fp in footprints], chars_remaining)
    node_shares = _waterfill_budgets([max(fp[1], 1) for fp in footprints], nodes_remaining)

    records: list[dict[str, Any]] = []
    extra_chars = 0
    extra_nodes = 0
    for idx, tc in enumerate(retained):
        cid, cname = headers[idx]
        raw_args = dict(tc.arguments or {})
        char_cap = char_shares[idx] + extra_chars
        node_cap = max(1, node_shares[idx] + extra_nodes)
        fits_inner, inner_nodes, inner_chars = _measure_json_footprint(
            raw_args,
            max_nodes=node_cap,
            max_depth=max_depth,
            max_string_characters=char_cap,
            max_collection_items=max_collection_items,
            initial_depth=3,
        )
        if fits_inner:
            bounded_args = raw_args
            extra_chars = max(0, char_cap - inner_chars)
            extra_nodes = max(0, node_cap - inner_nodes)
        else:
            nodes_budget = [node_cap]
            chars_budget = [char_cap]
            projected_args = _project_bounded_value(
                raw_args,
                depth=3,
                max_depth=max_depth,
                nodes_budget=nodes_budget,
                chars_budget=chars_budget,
                max_collection_items=max_collection_items,
            )
            bounded_args = projected_args if isinstance(projected_args, dict) else {}
            extra_chars = max(0, chars_budget[0])
            extra_nodes = max(0, nodes_budget[0])
        records.append({"id": cid, "name": cname, "arguments": bounded_args})
    return records


@dataclass(frozen=True, slots=True)
class ProviderProjectionResult:
    handled: bool
    awaiting_trailing_done: bool = False


_PUBLIC_PROVIDER_REASONING_TYPES = frozenset(
    {
        "reasoning_summary_text",  # OpenAI Responses reasoning summaries
        "reasoning_content",  # OpenAI-compatible Chat reasoning deltas
        "reasoning",  # OpenAI-compatible Chat reasoning deltas
        "reasoning_text",  # OpenAI-compatible Chat reasoning deltas
        "thinking_delta",  # Anthropic extended-thinking deltas
        "thinking",  # extension transport thinking deltas
    }
)


def _tool_input_preview_event(
    call_id: str,
    tool_name: str,
    preview: dict[str, Any],
    iteration_id: str,
) -> AgentEvent:
    # Diff counts and private tool state are separate projection channels.
    public_preview = {
        key: value
        for key, value in preview.items()
        if key != "diff" and not key.startswith("_")
    }
    live_diff = preview.get("diff")
    return AgentEvent.tool_call(
        id=call_id,
        name=tool_name,
        args=public_preview,
        status="pending",
        group_id=iteration_id,
        step_id=call_id,
        iteration_id=iteration_id,
        phase="tool",
        diff=live_diff if isinstance(live_diff, dict) else None,
    )


async def project_non_text_provider_event(
    event: StreamEvent,
    *,
    stream_state: StreamAttemptState,
    stream_text: StreamTextState,
    live_text_streaming: bool,
    tool_tracker: Any,
    tool_registry: Any,
    tool_context: Any,
    process_event_factory: Callable[..., AgentEvent | None],
) -> AsyncIterator[AgentEvent | ProviderProjectionResult]:
    """Reduce tool/media/reasoning frames while leaving policy to the loop.

    ERROR, DONE, fallback, and text frames deliberately remain with their
    lifecycle coordinators because they can retry, terminate, or replace the
    active provider request.
    """

    if event.type == StreamEventType.TRANSPORT_ACTIVITY:
        # The received frame resets the existing provider wait. It owns no
        # model text, thinking, tool activity or user-visible progress.
        yield ProviderProjectionResult(True)
        return
    if event.type == StreamEventType.THINKING_CHUNK:
        reasoning_type = str(
            (getattr(event, "raw", {}) or {}).get("provider_reasoning_type") or ""
        )
        # Summary and raw reasoning are both public live events. The WS runner
        # persists only reasoning_summary_text; raw provider reasoning remains
        # an ephemeral stream that disappears when its reasoning item settles.
        displayable = reasoning_type in _PUBLIC_PROVIDER_REASONING_TYPES
        # Untagged block boundaries open/close the cell for the tagged deltas.
        boundary_only = (
            not reasoning_type
            and event.lifecycle in {"start", "end"}
            and str(getattr(event, "content_kind", "") or "") == "thinking"
        )
        if not displayable and not boundary_only:
            yield ProviderProjectionResult(True)
            return
        projected_reasoning_type = reasoning_type or "thinking"
        # Whitespace deltas preserve word and paragraph boundaries.
        if event.content or event.lifecycle in {"start", "end"}:
            yield AgentEvent.thinking_chunk(
                event.content,
                source="provider",
                visibility="timeline",
                phase="model",
                provider_reasoning_type=projected_reasoning_type,
                item_id=event.item_id,
                content_index=event.content_index,
                lifecycle=event.lifecycle,
            )
        yield ProviderProjectionResult(True)
        return
    if event.type == StreamEventType.PROVIDER_ACTIVITY:
        stream_state.saw_provider_activity = True
        activity = stream_state.accept_provider_activity(event.provider_activity)
        if activity is not None and activity.message:
            status = str(activity.status or "info").strip().lower()
            if status not in {"running", "completed", "failed", "info"}:
                status = "info"
            image_activity = (
                str(activity.kind or "").strip().lower() == "image_generation"
            )
            yield AgentEvent.progress(
                activity.message,
                stage="image_generation" if image_activity else "tool",
                status=status,
                id=f"provider:{activity.id or activity.kind or activity.name}",
                phase="image_generation" if image_activity else "tool",
                label=activity.name or activity.kind,
                summary=activity.message,
                detail=activity.detail,
                visibility="timeline",
                count=activity.count,
                ephemeral=status == "running",
            )
        yield ProviderProjectionResult(True)
        return
    if event.type == StreamEventType.IMAGE_CHUNK:
        stream_state.accept_provider_event(event)
        yield AgentEvent.image_chunk(event.image_data, event.image_media_type)
        yield ProviderProjectionResult(True)
        return
    if event.type not in {
        StreamEventType.TOOL_CALL_START,
        StreamEventType.TOOL_CALL_DELTA,
        StreamEventType.TOOL_CALL,
    }:
        yield ProviderProjectionResult(False)
        return

    outcome = stream_state.accept_provider_event(event)
    if event.type == StreamEventType.TOOL_CALL_START:
        start = event.tool_call_start
        if start is not None and start.id and start.name:
            stream_state.partial_tool_names[start.id] = start.name
            tool = tool_registry.get_tool(start.name)
            stream_state.partial_tool_previews[start.id] = (
                tool.create_streamed_input_preview_consumer(context=tool_context)
                if tool is not None else None
            )
            if start.name == "apply_patch" and _apply_patch_streaming_enabled(tool_context):
                stream_state.partial_patch_consumers[start.id] = ApplyPatchArgumentDiffConsumer()
            yield tool_call_pending_event(
                start,
                started_at=int(time.time() * 1000),
                iteration_id=stream_text.iteration_id,
                tool_registry=tool_registry,
            )
        yield ProviderProjectionResult(True)
        return
    if event.type == StreamEventType.TOOL_CALL_DELTA:
        delta = event.tool_call_delta
        if delta is not None and delta.id:
            consumer = stream_state.partial_tool_previews.get(delta.id)
            if consumer is not None:
                preview = consumer.consume(delta.partial_arguments)
                if preview is not None:
                    yield _tool_input_preview_event(
                        delta.id,
                        stream_state.partial_tool_names[delta.id],
                        preview,
                        stream_text.iteration_id,
                    )
            patch_consumer = stream_state.partial_patch_consumers.get(delta.id)
            if patch_consumer is not None:
                patch_event = patch_consumer.consume_diff(delta.id, delta.partial_arguments)
                if patch_event is not None:
                    yield AgentEvent.patch_apply_updated(
                        call_id=delta.id,
                        changes=patch_event["changes"],
                        tool_name=stream_state.partial_tool_names.get(delta.id, "apply_patch"),
                        iteration_id=stream_text.iteration_id,
                    )
        yield ProviderProjectionResult(True)
        return
    # The first typed tool frame proves any preceding unphased assistant text
    # was narration. Move it into the process buffer immediately so text that
    # arrives between non-final and final tool frames is appended in order.
    stream_text.reclassify_unphased_as_process()

    tool_only_batch = bool(
        (event.tool_calls_final or event.tool_calls_committed)
        and not stream_text.agent_message_started
        and not stream_state.tool_assistant_bridged
    )

    if (event.tool_calls_final or event.tool_calls_committed) and stream_text.agent_message_started:
        # A committed native tool item closes its preceding narration before
        # execution. Uncommitted previews still wait for the final batch.
        completed = stream_text.complete_active_agent_message(
            stream_text.active_agent_message_text,
            # An unphased provisional item is narration once a tool boundary
            # arrives; a provider-declared final item keeps its final source.
            source=(
                "model_final"
                if stream_text.active_agent_message_source == "model_final"
                else "commentary"
            ),
            status="completed",
        )
        if completed is not None:
            completed.data["tool_calls"] = _bounded_bridge_tool_calls(
                event.tool_calls if event.tool_calls_committed else stream_state.tool_calls
            )
            stream_state.tool_assistant_bridged = True
            yield completed
    elif tool_only_batch:
        # A tool-only provider response is an assistant message in Pi, but it
        # is not a visible MiniCode answer item. Reuse the existing hidden raw
        # stream envelope for the bridge-only message metadata; this avoids
        # duplicating public tool_call events or fabricating an empty answer.
        stream_state.tool_assistant_bridged = True
        yield AgentEvent.stream_event(
            provider="agent-loop",
            event_type="tool_only_assistant",
            data={
                "tool_calls": _bounded_bridge_tool_calls(stream_state.tool_calls),
            },
            sdk_only=True,
        )

    if event.tool_calls_committed or event.tool_calls_final:
        for call in event.tool_calls:
            consumer = stream_state.partial_tool_previews.pop(call.id, None)
            if consumer is not None:
                preview = consumer.finish(call.arguments)
                if preview is not None:
                    yield _tool_input_preview_event(
                        call.id, call.name, preview, stream_text.iteration_id,
                    )
            patch_consumer = stream_state.partial_patch_consumers.pop(call.id, None)
            if patch_consumer is not None:
                try:
                    patch_event = patch_consumer.finish(call.id, call.arguments)
                except ApplyPatchError:
                    patch_event = None
                if patch_event is not None:
                    yield AgentEvent.patch_apply_updated(
                        call_id=call.id,
                        changes=patch_event["changes"],
                        tool_name=call.name or "apply_patch",
                        iteration_id=stream_text.iteration_id,
                    )

    if event.tool_calls_committed:
        for call in event.tool_calls:
            if call.id not in stream_state.partial_tool_names:
                stream_state.partial_tool_names[call.id] = call.name
                pending_event = tool_call_pending_event(
                    ToolCallStartEvent(id=call.id, name=call.name),
                    started_at=int(time.time() * 1000), iteration_id=stream_text.iteration_id,
                    tool_registry=tool_registry,
                )
                if isinstance(call.arguments, dict):
                    pending_event.data["args"] = dict(call.arguments)
                yield pending_event
    tool_tracker.add_tools(list(outcome.complete_tool_calls))
    await asyncio.sleep(0)
    pending = stream_state.tool_calls
    if (event.tool_calls_final or event.tool_calls_committed) and pending:
        source = stream_text.process_text_source
        if live_text_streaming and source != "model_preamble_retracted":
            projected = stream_text.maybe_stream_process_text(
                source=source,
                event_factory=process_event_factory,
            )
            if projected is not None:
                yield projected
        projected = stream_text.flush_pending_process_text(
            pending,
            source=source,
            event_factory=process_event_factory,
        )
        if projected is not None:
            yield projected
    yield ProviderProjectionResult(
        True,
        awaiting_trailing_done=bool(pending and event.tool_calls_final),
    )
