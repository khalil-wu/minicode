"""Provider stream aggregation owned outside the main agent loop."""

from __future__ import annotations

from dataclasses import dataclass, field
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from backend.agent.message import AgentEvent
from backend.agent.provider_activity import reduce_provider_activity
from backend.llm.base import (
    ProviderActivityEvent,
    StreamEvent,
    StreamEventType,
    ToolCallEvent,
    UsageInfo,
)

if TYPE_CHECKING:
    from backend.tools.streamed_input_preview import StreamedInputPreviewConsumer


ProcessEventFactory = Callable[..., AgentEvent | None]
TextScrubber = Callable[[str], str]


@dataclass(slots=True, eq=False)
class ProviderTextItem:
    """The character storage of one assistant item, shared by its phase views."""

    chunks: list[str] = field(default_factory=list)
    phase: str = ""

    def text(self) -> str:
        return "".join(self.chunks)


@dataclass(frozen=True, slots=True)
class ProviderEventOutcome:
    """Structured result of accepting one provider protocol event.

    The loop still owns UI projection, but provider bookkeeping and the exact
    point at which a complete tool call becomes executable live here. This
    prevents retry paths from maintaining a second set of flags alongside the
    accepted provider payload.
    """

    complete_tool_calls: tuple[ToolCallEvent, ...] = ()
    final_tool_batch: bool = False
    provider_done: bool = False
    partial_tool_stream: bool = False


@dataclass(slots=True)
class StreamTextState:
    """Own all mutable text routing for one provider iteration.

    The main loop supplies provider events and consumes projected AgentEvents;
    it no longer owns a parallel set of closure variables for narration,
    commentary, agent-message lifecycle, and retry cleanup.
    """

    iteration_id: str = ""
    project_commentary_as_message: bool = False
    saw_final_answer_phase: bool = False
    agent_message_started: bool = False
    agent_message_sequence: int = 0
    active_agent_message_id: str = ""
    active_agent_message_source: str = ""
    # Source already published for the active item. ``item.started`` announces
    # the initial classification, so a delta only needs to carry a source when
    # the provider reclassifies the same item mid-stream. Repeating it on every
    # token would more than double the wire size of short deltas.
    published_agent_message_source: str = ""
    final_candidate_item_id: str = ""
    pending_unphased_item_id: str = ""
    process_text_emitted: bool = False
    process_text_streamed: bool = False
    process_text_source: str = "model_preamble"
    _sanitizer_owner: StreamEvent | None = field(default=None, repr=False)
    _completed_provider_item_ids: set[str] = field(default_factory=set, repr=False)
    closed_response_messages: list[dict[str, Any]] = field(default_factory=list, repr=False)
    _completed_unphased_boundary: bool = False
    _close_active_before_next_delta: bool = False
    _ordered_text: list[str] = field(default_factory=list, repr=False)
    _final_item: ProviderTextItem | None = field(default=None, repr=False)
    _current_final_item: ProviderTextItem | None = field(default=None, repr=False)
    _current_final_item_id: str = ""
    _unphased_item: ProviderTextItem | None = field(default=None, repr=False)
    _process_item: ProviderTextItem | None = field(default=None, repr=False)
    _active_item: ProviderTextItem | None = field(default=None, repr=False)
    _completed_messages: dict[str, str] = field(default_factory=dict, repr=False)
    _process_generation: int = 0
    _process_emitted_generation: int = -1
    _process_cursor: int = 0
    _process_cursor_generation: int = -1
    _process_cursor_source: str = ""
    _process_tail: list[str] = field(default_factory=list, repr=False)
    _process_has_visible_text: bool = False
    _process_emitted_item: ProviderTextItem | None = field(default=None, repr=False)
    _process_emitted_count: int = 0

    @property
    def full_text(self) -> str:
        return "".join(self._ordered_text)

    @property
    def final_candidate_text(self) -> str:
        return self._final_item.text() if self._final_item is not None else ""

    @property
    def final_candidate_completed(self) -> bool:
        return (
            not self.agent_message_started
            and bool(self.final_candidate_item_id)
            and self.final_candidate_item_id in self._completed_messages
        )

    @property
    def pending_unphased_text(self) -> str:
        return self._unphased_item.text() if self._unphased_item is not None else ""

    @property
    def pending_unphased_visible_text(self) -> str:
        return self.pending_unphased_text

    @property
    def pending_process_text(self) -> str:
        return self._process_item.text() if self._process_item is not None else ""

    @property
    def active_agent_message_text(self) -> str:
        return self._active_item.text() if self._active_item is not None else ""

    @property
    def emitted_agent_messages(self) -> dict[str, str]:
        result = dict(self._completed_messages)
        if self.agent_message_started:
            result[self.active_agent_message_id] = self.active_agent_message_text
        return result

    @property
    def process_text_last_emitted(self) -> str:
        item = self._process_emitted_item
        return "".join(item.chunks[:self._process_emitted_count]).strip() if item is not None else ""

    @property
    def has_unphased_text(self) -> bool:
        return self._unphased_item is not None and any(self._unphased_item.chunks)

    def record_visible_text(self, delta: str) -> None:
        if delta:
            self._ordered_text.append(delta)

    def append_final_text(self, delta: str, *, item_id: str = "") -> ProviderTextItem:
        if (self._current_final_item is None
                or (item_id and self._current_final_item_id and item_id != self._current_final_item_id)):
            self._current_final_item = ProviderTextItem()
        if item_id:
            self._current_final_item_id = item_id
        self._current_final_item.chunks.append(delta)
        # Codex updates last_agent_message only for a nonblank visible item.
        # A later whitespace/hidden-only item still owns its real lifecycle,
        # while leaving the previously completed visible answer selected.
        if delta.strip():
            self._final_item = self._current_final_item
            self.final_candidate_item_id = self._current_final_item_id
        return self._current_final_item

    def replace_final_text(self, text: str) -> None:
        self._final_item = ProviderTextItem([text]) if text else None
        self._current_final_item = self._final_item
        self._current_final_item_id = self.final_candidate_item_id

    @property
    def sanitizer_owner(self) -> StreamEvent | None:
        return self._sanitizer_owner

    @sanitizer_owner.setter
    def sanitizer_owner(self, value: StreamEvent | None) -> None:
        previous = self._sanitizer_owner
        self._sanitizer_owner = value
        if (
            value is None
            and previous is not None
            and getattr(previous, "lifecycle", "") == "item_completed"
        ):
            self.mark_provider_item_completed(
                item_id=str(getattr(previous, "item_id", "") or "")
            )

    def mark_provider_item_completed(self, *, item_id: str = "") -> None:
        """Record an authoritative provider ``item_completed`` boundary.

        Once a native assistant message has completed, subsequent unphased
        messages must start a fresh item and text slot instead of appending
        into the previous provisional item.
        """
        clean_id = str(item_id or "").strip()
        if clean_id:
            self._completed_provider_item_ids.add(clean_id)
        if self._unphased_item is not None and (
            not clean_id
            or not self.pending_unphased_item_id
            or clean_id == self.pending_unphased_item_id
        ):
            self._completed_unphased_boundary = True

    def _should_start_new_unphased_item(self) -> bool:
        if self._unphased_item is None or not self._completed_unphased_boundary:
            return False
        # While finish_provider_text_item() is flushing a completed item's held
        # sanitizer tail, sanitizer_owner is cleared to None; those trailing
        # characters still belong to that completed item.
        owner = self._sanitizer_owner
        if owner is None:
            return False
        owner_id = str(getattr(owner, "item_id", "") or "").strip()
        if owner_id and self.pending_unphased_item_id and owner_id == self.pending_unphased_item_id:
            return False
        return True

    def append_unphased_text(self, delta: str) -> ProviderTextItem:
        if self._should_start_new_unphased_item():
            self.accept_unphased_answer(item_id=self.pending_unphased_item_id)
            self._completed_unphased_boundary = False
            if self.agent_message_started:
                self._close_active_before_next_delta = True
        if self._unphased_item is None:
            self._unphased_item = ProviderTextItem()
        self._unphased_item.chunks.append(delta)
        return self._unphased_item

    def append_process_text(self, delta: str) -> ProviderTextItem:
        if self._process_item is None:
            self._process_item = ProviderTextItem()
        self._process_item.chunks.append(delta)
        return self._process_item

    def append_agent_text(self, delta: str, *, source: str = "", item_id: str = "") -> ProviderTextItem:
        active_item_completed = bool(
            self.active_agent_message_id
            and self.active_agent_message_id in self._completed_provider_item_ids
        )
        preserve = (
            self.has_live_provisional_item
            and source in {"", "pending", "model_final"}
            and not active_item_completed
            and not self._close_active_before_next_delta
        )
        same_item = not item_id or item_id == self.active_agent_message_id or preserve
        item = self._active_item if self.agent_message_started and same_item else None
        if item is None:
            item = ProviderTextItem()
        item.chunks.append(delta)
        return item

    def replace_pending_process_text(self, text: str) -> None:
        self._process_item = ProviderTextItem([text]) if text else None
        self._process_generation += 1

    @property
    def has_live_provisional_item(self) -> bool:
        """A still-unclassified assistant item already owns the unphased text.

        Live projection publishes unphased narration under ``source=pending``
        before the provider reveals whether it was commentary or the answer.
        While that item is open it is the public representation of those exact
        characters, so neither the process buffer nor a transport item-id switch
        may duplicate or reorder them.
        """

        return self.agent_message_started and self.active_agent_message_source == "pending"

    def start_agent_message(
        self,
        *,
        source: str = "",
        item_id: str = "",
        text_item: ProviderTextItem | None = None,
    ) -> AgentEvent | None:
        if self.agent_message_started:
            return None
        self.agent_message_sequence += 1
        item_prefix = self.iteration_id or "turn"
        self.active_agent_message_id = item_id or (
            f"{item_prefix}:agent-message:{self.agent_message_sequence}"
        )
        self._active_item = text_item if text_item is not None else ProviderTextItem()
        self.active_agent_message_source = source
        self.published_agent_message_source = source
        self.agent_message_started = True
        return AgentEvent.agent_message_started(
            item_id=self.active_agent_message_id,
            source=source,
            phase=self._active_item.phase,
        )

    def update_active_message_phase(self, item_id: str, phase: str) -> None:
        if self._active_item is not None and (not item_id or item_id == self.active_agent_message_id):
            self._active_item.phase = phase

    def project_agent_message_delta(
        self,
        delta: str,
        *,
        text_item: ProviderTextItem,
        source: str = "",
        item_id: str = "",
    ) -> tuple[AgentEvent, ...]:
        if not delta:
            return ()
        events: list[AgentEvent] = []
        # Anthropic content blocks and a few OpenAI-compatible transports may
        # expose a transport item id on every chunk (or change it when the
        # stream switches from text to a tool block).  Pi keeps one assistant
        # message for the whole provider turn, and Codex only closes an item at
        # an actual lifecycle boundary.  A provisional/unphased message is
        # therefore a logical item, not a new public item for every provider
        # id.  Preserve that id while the text is still being classified; the
        # tool boundary or DONE event will complete it with its final source.
        active_item_completed = bool(
            self.active_agent_message_id
            and self.active_agent_message_id in self._completed_provider_item_ids
        )
        force_close_active = bool(self._close_active_before_next_delta)
        self._close_active_before_next_delta = False
        preserve_provisional_item = (
            self.has_live_provisional_item
            and source in {"", "pending", "model_final"}
            and not active_item_completed
            and not force_close_active
        )
        if self.agent_message_started and (
            force_close_active
            or (
                item_id
                and self.active_agent_message_id != item_id
                and not preserve_provisional_item
            )
        ):
            completed_source = (
                "model_final"
                if self.active_agent_message_source in {"", "pending"}
                else self.active_agent_message_source
            )
            completed = self.complete_active_agent_message(
                self.active_agent_message_text,
                source=completed_source,
                status="completed",
            )
            if completed is not None:
                events.append(completed)
        effective_item_id = (
            self.active_agent_message_id
            if preserve_provisional_item
            else item_id
        )
        started = self.start_agent_message(source=source, item_id=effective_item_id, text_item=text_item)
        if started is not None:
            events.append(started)
        if source:
            self.active_agent_message_source = source
        self._active_item = text_item
        reclassified = (
            self.active_agent_message_source != self.published_agent_message_source
        )
        if reclassified:
            self.published_agent_message_source = self.active_agent_message_source
        events.append(
            AgentEvent.agent_message_delta(
                delta,
                item_id=self.active_agent_message_id,
                source=self.active_agent_message_source if reclassified else "",
            )
        )
        return tuple(events)

    def complete_active_agent_message(
        self,
        text: str,
        *,
        source: str,
        status: str,
        finish_reason: str = "",
        provider_raw: dict[str, Any] | None = None,
        content_token_count: int | None = None,
    ) -> AgentEvent | None:
        if not self.agent_message_started or not self.active_agent_message_id:
            return None
        item_id = self.active_agent_message_id
        phase = self._active_item.phase if self._active_item is not None else ""
        self._completed_messages[item_id] = text
        self.agent_message_started = False
        self.active_agent_message_id = ""
        self._active_item = None
        self.active_agent_message_source = ""
        self.published_agent_message_source = ""
        return AgentEvent.agent_message_completed(
            text,
            item_id=item_id,
            source=source,
            phase=phase,
            status=status,
            finish_reason=finish_reason,
            provider_raw=provider_raw,
            content_token_count=content_token_count,
        )

    def cancel_active_agent_message(self) -> AgentEvent | None:
        return self.complete_active_agent_message(
            self.active_agent_message_text,
            source="cancelled",
            status="cancelled",
        )

    def pending_recovery_text(self, scrub: TextScrubber) -> str:
        if self.saw_final_answer_phase and self.final_candidate_text.strip():
            return scrub(self.final_candidate_text)
        if self.pending_unphased_text.strip():
            return scrub(self.pending_unphased_text)
        if self.final_candidate_text.strip():
            return scrub(self.final_candidate_text)
        return ""

    def accepted_answer_text(self, scrub: TextScrubber) -> str:
        if self.saw_final_answer_phase:
            return scrub(self.final_candidate_text)
        return scrub(self.pending_unphased_text or self.final_candidate_text)

    def clear_pending(self) -> None:
        self._process_item = None
        self._unphased_item = None
        self.pending_unphased_item_id = ""
        self._completed_unphased_boundary = False
        self._close_active_before_next_delta = False
        self._process_generation += 1

    def clear_pending_process_text(self) -> None:
        """Clear commentary without discarding an unphased answer candidate."""
        self._process_item = None
        self._process_generation += 1

    def process_buffer(self) -> str:
        if self.has_live_provisional_item:
            return self.pending_process_text.strip()
        return (
            f"{self.pending_process_text}{self.pending_unphased_visible_text}".strip()
        )

    def reclassify_unphased_as_process(self) -> None:
        """Move provisional assistant text across the tool-use boundary in order."""
        item = self._unphased_item
        if item is not None and not self.has_live_provisional_item:
            if self._process_item is None:
                self._process_item = item
            elif self._process_item is not item:
                self._process_item.chunks[:0] = item.chunks
            self._process_generation += 1
        self._unphased_item = None
        self.pending_unphased_item_id = ""
        self._completed_unphased_boundary = False
        self._close_active_before_next_delta = False

    def maybe_stream_process_text(
        self,
        *,
        source: str,
        event_factory: ProcessEventFactory,
    ) -> AgentEvent | None:
        item = self._process_item
        if item is None:
            return None
        same_view = (
            self._process_cursor_generation == self._process_generation
            and self._process_cursor_source == source
        )
        if not same_view:
            self._process_cursor = 0
            self._process_tail.clear()
            self._process_has_visible_text = False
        self._process_cursor_generation = self._process_generation
        self._process_cursor_source = source
        output: list[str] = []
        for chunk in item.chunks[self._process_cursor:]:
            if not self._process_has_visible_text:
                chunk = chunk.lstrip()
            visible = chunk.rstrip()
            if visible:
                output.extend(self._process_tail)
                self._process_tail.clear()
                output.append(visible)
                self._process_has_visible_text = True
                suffix = chunk[len(visible):]
                if suffix:
                    self._process_tail.append(suffix)
            elif chunk and self._process_has_visible_text:
                self._process_tail.append(chunk)
        self._process_cursor = len(item.chunks)
        delta = "".join(output)
        if not delta:
            return None
        incremental = (
            self.process_text_streamed
            and self.process_text_source == source
            and self._process_emitted_generation == self._process_generation
        )
        self._process_emitted_item = item
        self._process_emitted_count = self._process_cursor
        self._process_emitted_generation = self._process_generation
        self.process_text_emitted = True
        self.process_text_streamed = True
        self.process_text_source = source
        if incremental:
            return AgentEvent.agent_item_delta(
                delta,
                item_id=f"{self.iteration_id}:model-output:{source or 'stream'}",
            )
        return event_factory(
            delta,
            [],
            iteration_id=self.iteration_id,
            source=source,
            status="running",
        )

    def accept_unphased_answer(self, *, item_id: str = "") -> None:
        if self._unphased_item is None:
            return
        self._current_final_item = self._unphased_item
        self._current_final_item_id = item_id or self.pending_unphased_item_id
        if self._unphased_item.text().strip():
            self._final_item = self._unphased_item
            self.final_candidate_item_id = self._current_final_item_id
        self._unphased_item = None
        self.pending_unphased_item_id = ""
        self._completed_unphased_boundary = False

    def flush_pending_process_text(
        self,
        tool_calls: list[ToolCallEvent] | None,
        *,
        source: str | None,
        event_factory: ProcessEventFactory,
    ) -> AgentEvent | None:
        text = self.process_buffer()
        self.clear_pending()
        if not text:
            return None
        self.process_text_emitted = True
        self.process_text_streamed = False
        resolved_source = source or self.process_text_source
        self.process_text_source = resolved_source
        return event_factory(
            text,
            tool_calls or [],
            iteration_id=self.iteration_id,
            source=resolved_source,
            status="completed",
        )

    def reset_for_retry(self) -> None:
        self._sanitizer_owner = None
        self._completed_provider_item_ids.clear()
        self.closed_response_messages.clear()
        self._completed_unphased_boundary = False
        self._close_active_before_next_delta = False
        self._ordered_text.clear()
        self._final_item = None
        self._current_final_item = None
        self._current_final_item_id = ""
        self.final_candidate_item_id = ""
        self.clear_pending()

    def reset_for_provider_retry(self) -> None:
        self.reset_for_retry()
        self._completed_messages.clear()
        self.saw_final_answer_phase = False
        self.process_text_emitted = False
        self.process_text_streamed = False
        self._process_emitted_item = None
        self._process_emitted_count = 0
        self._process_emitted_generation = -1
        self._process_cursor = 0
        self._process_cursor_generation = -1
        self._process_cursor_source = ""
        self._process_tail.clear()
        self._process_has_visible_text = False
        self.process_text_source = "model_preamble"

    def sanitize(self, scrub: TextScrubber) -> None:
        full = self.full_text
        if "<" in full:
            self._ordered_text[:] = [scrub(full)]
        seen: set[int] = set()
        for item in (self._final_item, self._current_final_item, self._unphased_item, self._process_item, self._active_item):
            if item is not None and id(item) not in seen:
                seen.add(id(item))
                value = item.text()
                if "<" in value:
                    item.chunks[:] = [scrub(value)]


@dataclass(slots=True)
class StreamAttemptState:
    """Mutable provider output accumulated across one turn iteration.

    Lists and dictionaries are mutated in place so retry paths cannot
    accidentally retain aliases to an abandoned provider payload.
    """

    tool_calls: list[ToolCallEvent] = field(default_factory=list)
    usage: UsageInfo = field(default_factory=UsageInfo)
    raw_done: dict[str, Any] = field(default_factory=dict)
    raw_final_text: dict[str, Any] = field(default_factory=dict)
    response_items: list[dict[str, Any]] = field(default_factory=list)
    responses_transport: str | None = None
    response_phase: str = ""
    finish_reason: str = ""
    provider_done: bool = False
    end_turn: bool | None = None
    rate_limits_updated: bool = False
    includes_reasoning: bool | None = None
    token_usage_accounted: bool = False
    saw_partial_tool_call: bool = False
    has_non_text_result: bool = False
    # Provider thinking/activity is observable progress, but it is still
    # replay-safe. Visible text and media cross the authentication replay
    # boundary; keep that fact separate from the provider payload itself.
    saw_visible_output: bool = False
    saw_provider_activity: bool = False
    final_tool_batch_received: bool = False
    tool_assistant_bridged: bool = False
    committed_tool_ids: set[str] = field(default_factory=set)
    private_tool_call_ids: set[str] = field(default_factory=set)
    partial_tool_names: dict[str, str] = field(default_factory=dict)
    partial_tool_previews: dict[str, StreamedInputPreviewConsumer | None] = field(default_factory=dict)
    partial_patch_consumers: dict[str, Any] = field(default_factory=dict)
    provider_activities: dict[str, ProviderActivityEvent] = field(
        default_factory=dict
    )

    def accept_provider_activity(
        self,
        activity: ProviderActivityEvent | None,
    ) -> ProviderActivityEvent | None:
        """Reduce one provider lifecycle frame into an informative snapshot.

        The same provider-managed operation emits several frames under one id.
        Later terminal frames frequently omit safe metadata exposed earlier;
        they are updates, not instructions to erase those fields.
        """

        if activity is None:
            return None
        activity_key = str(
            activity.id or activity.kind or activity.name or ""
        ).strip()
        if not activity_key:
            return activity
        previous = self.provider_activities.get(activity_key)
        merged = reduce_provider_activity(previous, activity)
        if previous == merged:
            return None
        self.provider_activities[activity_key] = merged
        return merged

    def accept_provider_event(self, event: StreamEvent) -> ProviderEventOutcome:
        """Accept protocol state without making presentation decisions."""

        if event.usage is not None:
            self.usage = event.usage
        if event.type == StreamEventType.IMAGE_CHUNK:
            self.has_non_text_result = bool(event.image_data) or self.has_non_text_result
            self.saw_visible_output = bool(event.image_data) or self.saw_visible_output
            return ProviderEventOutcome()
        if event.type in {
            StreamEventType.TOOL_CALL_START,
            StreamEventType.TOOL_CALL_DELTA,
        }:
            self.saw_partial_tool_call = True
            return ProviderEventOutcome(partial_tool_stream=True)
        if event.type == StreamEventType.TOOL_CALL:
            if event.provider_items:
                self.response_items[:] = event.provider_items
            complete = tuple(event.tool_calls)
            self.merge_tool_calls(list(complete))
            self.saw_partial_tool_call = self.saw_partial_tool_call or bool(complete)
            self.final_tool_batch_received = self.final_tool_batch_received or bool(
                event.tool_calls_final
            )
            return ProviderEventOutcome(
                complete_tool_calls=complete,
                final_tool_batch=bool(event.tool_calls_final),
                partial_tool_stream=self.saw_partial_tool_call,
            )
        if event.type == StreamEventType.DONE:
            self.provider_done = True
            self.end_turn = event.end_turn
            raw = dict(getattr(event, "raw", {}) or {})
            self.accept_done_payload(
                finish_reason=event.finish_reason,
                raw=raw,
                response_items=[
                    dict(item)
                    for item in (getattr(event, "provider_items", []) or [])
                    if isinstance(item, dict)
                ],
                response_phase=(
                    str(getattr(event, "phase", "") or "").strip()
                    or str(raw.get("response_message_phase") or "").strip()
                ),
            )
            return ProviderEventOutcome(provider_done=True)
        return ProviderEventOutcome()

    def merge_tool_calls(self, incoming: list[ToolCallEvent]) -> None:
        if not incoming:
            return
        by_id: dict[tuple[str, bool], list[int]] = {}
        for index, tool_call in enumerate(self.tool_calls):
            by_id.setdefault((tool_call.id, tool_call.native_type == "tool_search_call"), []).append(index)
        incoming_occurrences: dict[tuple[str, bool], int] = {}
        for tool_call in incoming:
            key = (tool_call.id, tool_call.native_type == "tool_search_call")
            occurrence = incoming_occurrences.get(key, 0)
            incoming_occurrences[key] = occurrence + 1
            matching_indexes = by_id.get(key, [])
            if occurrence >= len(matching_indexes):
                index = len(self.tool_calls)
                self.tool_calls.append(tool_call)
                by_id.setdefault(key, []).append(index)
            else:
                self.tool_calls[matching_indexes[occurrence]] = tool_call

    def replace_tool_calls(self, incoming: list[ToolCallEvent]) -> None:
        self.tool_calls[:] = incoming

    def take_unsettled_tool_announcements(self) -> tuple[tuple[str, str], ...]:
        """Tool blocks the provider announced but never completed.

        A provider that stops mid tool-call (output limit, cut stream) has
        already published a pending block: the client is showing a card whose
        arguments never arrive, so the call is never executed and no result can
        close it.  The abandoning path owns settling those blocks, so hand them
        over exactly once and forget them.
        """

        settled = {
            str(tool_call.id or "")
            for tool_call in self.tool_calls
            if str(tool_call.id or "")
        }
        abandoned = tuple(
            (tool_id, name)
            for tool_id, name in self.partial_tool_names.items()
            if tool_id and tool_id not in settled
        )
        for tool_id, _ in abandoned:
            self.partial_tool_names.pop(tool_id, None)
            self.partial_tool_previews.pop(tool_id, None)
            self.partial_patch_consumers.pop(tool_id, None)
        return abandoned

    def reset_provider_payload(self) -> None:
        self.tool_calls.clear()
        self.usage = UsageInfo()
        self.raw_done.clear()
        self.raw_final_text.clear()
        self.response_items.clear()
        self.response_phase = ""
        self.finish_reason = ""
        self.provider_done = False
        self.end_turn = None
        self.rate_limits_updated = False
        self.includes_reasoning = None
        self.token_usage_accounted = False
        self.has_non_text_result = False
        self.saw_visible_output = False
        self.saw_provider_activity = False
        self.saw_partial_tool_call = False
        self.final_tool_batch_received = False
        self.tool_assistant_bridged = False
        self.partial_tool_names.clear()
        self.private_tool_call_ids.clear()
        self.partial_tool_previews.clear()
        self.partial_patch_consumers.clear()
        self.provider_activities.clear()

    @property
    def incomplete_tool_stream(self) -> bool:
        return self.saw_partial_tool_call and not self.tool_calls

    def accept_done_payload(
        self,
        *,
        finish_reason: str,
        raw: dict[str, Any] | None,
        response_items: list[dict[str, Any]] | None,
        response_phase: str,
    ) -> None:
        self.finish_reason = str(finish_reason or "")
        self.raw_done.update(dict(raw or {}))
        if response_items or not self.committed_tool_ids:
            self.response_items[:] = list(response_items or [])
        self.response_phase = str(response_phase or self.response_phase or "")
