"""Conversation history container owned by :class:`ContextBuilder`.

Extracted from ``backend/agent/context.py`` so the ordered message list and
its derived accounting (frozen provider prefix, durable timestamps, token
cache) live in one independently testable unit. ``ContextBuilder`` composes
this store and delegates mutation through it; business logic (compaction,
budgets, media recovery) stays in the builder but operates on
``history.messages``. This mirrors how Codex keeps ``ContextManager`` and Pi
keeps session storage as separate components.
"""

from __future__ import annotations

import time
from collections import Counter, deque
from itertools import islice
from copy import deepcopy
from typing import Any, Callable, NamedTuple

from backend.llm.base import LLMMessage, ToolCallEvent, estimate_llm_message_tokens, estimate_text_tokens
from backend.agent.context_ledger import estimate_native_attachments


class _HistoryAccounting(NamedTuple):
    category: str
    source: str
    tokens: int
    attachment_tokens: int
    attachment_count: int
    attachment_sources: tuple[str, ...]

MessageEstimator = Callable[[LLMMessage, Any | None], int]


def _estimate_content_tokens(content: Any) -> int:
    """Use the shared model-visible text estimate."""
    if isinstance(content, str):
        return estimate_text_tokens(content)
    if content is None:
        return 0
    return estimate_text_tokens(str(content))


def estimate_message_tokens(
    content: Any,
    tool_calls: list[ToolCallEvent] | None = None,
) -> int:
    """Rough per-message token estimate used by the history token cache."""
    return estimate_llm_message_tokens(LLMMessage(role="assistant", content=str(content or ""), tool_calls=tool_calls))


def is_standalone_named_tool_output(message: LLMMessage) -> bool:
    """Return True for a legal named FunctionCallOutput with call_id=None.

    Mirrors ``codex-rs/core/src/context_manager/normalize.rs:200-207``: only
    ``FunctionCallOutput { call_id: Some(call_id), .. }`` without a matching
    call is an orphan; standalone named client/context outputs with no
    ``call_id`` are valid history items.
    """
    if message.role != "tool":
        return False
    if str(message.tool_call_id or "").strip():
        return False
    if not str(message.name or "").strip():
        return False
    if message.client_authored or message.content_kind in {
        "turn.tool_output",
        "additional_context.tool_output",
    }:
        return True
    return any(
        isinstance(item, dict)
        and item.get("type") == "function_call_output"
        and (item.get("call_id") is None or not str(item.get("call_id") or "").strip())
        and bool(str(item.get("name") or "").strip())
        for item in (message.provider_items or ())
    )


def repair_tool_messages(
    messages: list[LLMMessage],
) -> tuple[list[LLMMessage], int, int]:
    """Pair assistant tool_calls with their tool results.

    Ordinary results belong to the immediately preceding assistant calls.
    Native search results and calls retained in a Responses compaction
    window can have their results later in the history.
    Interrupted streams and older
    snapshots can leave either dangling assistant tool_calls or orphan tool
    messages. Returns ``(repaired, inserted, dropped)`` where ``inserted``
    counts synthesized placeholders for dangling calls and ``dropped`` counts
    orphan tool messages removed.

    This is the single implementation used both for the live history
    (``ConversationHistory.repair``) and for budget-filtered projections
    (``ContextBuilder._get_history_within_budget``).
    """

    def make_placeholder(call_id: str, tool_name: str) -> LLMMessage:
        return LLMMessage(
            role="tool",
            content=(
                f"[Tool call '{tool_name}' did not complete with a recorded result; "
                "the execution outcome is unknown.]"
            ),
            name=tool_name,
            tool_call_id=call_id,
            content_kind="history.missing_tool_output",
            is_error=True,
        )

    repaired: list[LLMMessage] = []
    # Local names distinguish parallel native call types sharing an ID.
    pending: dict[tuple[str, str | None], str] = {}
    counts: Counter[str] = Counter()
    inserted = 0
    dropped = 0

    # Codex normalize.rs:37–94, 171–233. Retain the original position of
    # typed search outputs, including calls retained by native compaction.
    typed_results = {
        m.tool_call_id: index for index, m in enumerate(messages)
        if m.role == "tool" and m.tool_call_id and m.tool_search_output is not None
    }
    pending_search: set[str] = set()
    # Calls inside encrypted-window carriers have no LLMMessage.tool_calls.
    # Keep their exposed function/custom slots until the real output arrives,
    # without synthesizing placeholders into durable history.
    window_calls: dict[tuple[str, bool], str | None] = {}

    def flush_pending() -> None:
        nonlocal inserted
        for (call_id, _), name in pending.items():
            repaired.append(make_placeholder(call_id, name))
            inserted += 1
        pending.clear()

    for index, message in enumerate(messages):
        for provider_item in message.provider_items or ():
            if provider_item.get("type") == "responses_compaction":
                for item in provider_item.get("output") or ():
                    call_id = item.get("call_id")
                    if not isinstance(call_id, str) or not call_id:
                        continue
                    kind = item.get("type")
                    if kind in {"function_call", "local_shell_call", "custom_tool_call"}:
                        window_calls[call_id, kind == "custom_tool_call"] = item.get("name")
                    elif kind in {"function_call_output", "custom_tool_call_output"}:
                        window_calls.pop((call_id, kind == "custom_tool_call_output"), None)
                    elif kind == "tool_search_call" and typed_results.get(call_id, -1) > index:
                        pending_search.add(call_id)
            elif provider_item.get("type") == "tool_search_call" and typed_results.get(provider_item.get("call_id"), -1) > index:
                pending_search.add(provider_item["call_id"])
        if message.role == "assistant":
            flush_pending()
            repaired.append(message)
            counts = Counter(call.id for call in message.tool_calls or ())
            for tool_call in message.tool_calls or []:
                is_search = tool_call.native_type == "tool_search_call" or (
                    tool_call.name == "tool_search" and any(
                        item.get("type") == "tool_search_call" and item.get("call_id") == tool_call.id
                        for item in message.provider_items or ()
                    )
                )
                if is_search and typed_results.get(tool_call.id, -1) > index:
                    pending_search.add(tool_call.id)
                    continue
                pending[tool_call.id, tool_call.name if counts[tool_call.id] > 1 else None] = tool_call.name
            continue
        if message.role == "tool":
            call_id = str(message.tool_call_id or "").strip()
            if message.content_kind == "code_mode.notify" and call_id:
                repaired.append(message)
                continue
            if is_standalone_named_tool_output(message):
                flush_pending()
                repaired.append(message)
                continue
            if message.tool_search_output is not None and call_id in pending_search:
                repaired.append(message)
                pending_search.remove(call_id)
                continue
            # Legacy search results and repair markers have no typed payload.
            key = (call_id, message.name if counts[call_id] > 1 else None)
            if window_calls and message.tool_search_output is None and message.content_kind != "history.missing_tool_output":
                # Match the Responses projection's custom-call discriminator.
                # A live batch can reuse an ID from a different retained kind.
                custom = (call_id, True) in window_calls and (not message.name or window_calls[call_id, True] == message.name)
                slot = (call_id, custom)
                if slot in window_calls and (key not in pending or (
                    pending[key] != message.name and window_calls[slot] == message.name
                )):
                    repaired.append(message)
                    del window_calls[slot]
                    continue
            if call_id and key in pending:
                repaired.append(message)
                del pending[key]
            else:
                dropped += 1
            continue
        flush_pending()
        repaired.append(message)

    flush_pending()
    return repaired, inserted, dropped


def group_messages(messages: list[LLMMessage]) -> list[list[LLMMessage]]:
    """Group each assistant tool_calls message with its adjacent tool results."""
    groups: list[list[LLMMessage]] = []
    index = 0
    while index < len(messages):
        message = messages[index]
        group = [message]
        if message.role == "assistant" and message.tool_calls:
            call_ids = {call.id for call in message.tool_calls if call.id}
            cursor = index + 1
            while cursor < len(messages):
                candidate = messages[cursor]
                if candidate.role != "tool":
                    break
                is_code_mode_notify = (
                    candidate.content_kind == "code_mode.notify"
                    and bool(str(candidate.tool_call_id or "").strip())
                )
                if (
                    call_ids
                    and candidate.tool_call_id not in call_ids
                    and not is_code_mode_notify
                ):
                    break
                group.append(candidate)
                cursor += 1
            index = cursor
        else:
            index += 1
        groups.append(group)
    return groups


def group_raw_messages(messages: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Same grouping as :func:`group_messages` for raw snapshot dictionaries."""
    groups: list[list[dict[str, Any]]] = []
    index = 0
    while index < len(messages):
        message = messages[index]
        group = [message]
        tool_calls = message.get("tool_calls") if isinstance(message, dict) else None
        if (
            message.get("role") == "assistant"
            and isinstance(tool_calls, list)
            and tool_calls
        ):
            call_ids = {
                str(call.get("id") or "")
                for call in tool_calls
                if isinstance(call, dict) and str(call.get("id") or "")
            }
            cursor = index + 1
            while cursor < len(messages):
                candidate = messages[cursor]
                if not isinstance(candidate, dict) or candidate.get("role") != "tool":
                    break
                candidate_call_id = str(candidate.get("tool_call_id") or "").strip()
                is_code_mode_notify = (
                    str(candidate.get("content_kind") or "") == "code_mode.notify"
                    and bool(candidate_call_id)
                )
                if (
                    call_ids
                    and candidate_call_id not in call_ids
                    and not is_code_mode_notify
                ):
                    break
                group.append(candidate)
                cursor += 1
            index = cursor
        else:
            index += 1
        groups.append(group)
    return groups


class ConversationHistory:
    """Owns the ordered message list and its derived accounting.

    ``ContextBuilder`` exposes this object through property delegates
    (``_history``, ``_history_frozen_count``, ...) so existing builder logic
    keeps working while every mutation funnels through this store.
    """

    def __init__(self, estimator: MessageEstimator | None = None) -> None:
        self.messages: list[LLMMessage] = []
        # Number of transcript messages whose exact bytes have already been
        # handed to a provider. Once a message is in this prefix, runtime
        # refresh/cleanup must never rewrite it.
        self.frozen_count = 0
        self.generation = 0
        # Older snapshots have no sent-boundary marker. Treat their durable
        # transcript as already sent and carry that conservative assumption
        # through partial hydration.
        self.frozen_metadata_present = False
        self.pending_hydration_frozen_prefix_count = 0
        self.last_message_timestamp_ms = 0
        self._estimator = estimator or estimate_llm_message_tokens
        self._token_estimates: list[int] = []
        self._tokens_total = 0
        self.revision = 0
        self._changes: deque[tuple[int, int]] = deque(maxlen=256)
        self._accounting: list[_HistoryAccounting] = []
        self._ledger = {key: {"tokens": 0, "items": 0, "sources": Counter()} for key in ("history", "tool_results", "files_attachments")}

    @staticmethod
    def _account(message: LLMMessage, estimate: int) -> _HistoryAccounting:
        tokens, count, sources = estimate_native_attachments(message.images, message.documents)
        return _HistoryAccounting(
            "tool_results" if message.role == "tool" else "history",
            "" if message.private_model_only else str(message.name or "tool") if message.role == "tool" else str(message.role or "message"),
            max(0, estimate - tokens), tokens, count, tuple(sources),
        )

    def _add_account(self, entry: _HistoryAccounting, sign: int) -> None:
        for category, tokens, count, sources in (
            (entry.category, entry.tokens, 1, (entry.source,)),
            ("files_attachments", entry.attachment_tokens, entry.attachment_count, entry.attachment_sources),
        ):
            row = self._ledger[category]
            row["tokens"] += sign * tokens
            row["items"] += sign * count
            for source in sources:
                if not source:
                    continue
                row["sources"][source] += sign
                if row["sources"][source] == 0:
                    del row["sources"][source]

    def ledger_categories(self) -> dict[str, dict[str, Any]]:
        return {key: {"tokens": row["tokens"], "items": row["items"],
                      "source_count": len(row["sources"]), "sources": list(islice(row["sources"], 12))}
                for key, row in self._ledger.items()}

    def _changed(self, index: int) -> None:
        self.revision += 1
        self._changes.append((self.revision, index))

    def changed_since(self, revision: int) -> int:
        """Earliest changed message, or a full replacement after cursor expiry."""
        if revision == self.revision:
            return len(self.messages)
        if not self._changes or revision < self._changes[0][0] - 1:
            return 0
        return min(index for version, index in self._changes if version > revision)

    # ── queries ──

    def __len__(self) -> int:
        return len(self.messages)

    @property
    def token_estimates(self) -> list[int]:
        return self._token_estimates

    @property
    def tokens_total(self) -> int:
        return self._tokens_total

    # ── mutation ──

    def append(self, message: LLMMessage, *, raw_content: Any | None = None) -> None:
        """Append one message with a durable timestamp and token estimate."""
        now_ms = max(1, int(time.time() * 1000))
        if message.timestamp_ms is None:
            message.timestamp_ms = max(now_ms, self.last_message_timestamp_ms + 1)
        else:
            try:
                message.timestamp_ms = max(1, int(message.timestamp_ms))
            except (TypeError, ValueError):
                message.timestamp_ms = max(1, self.last_message_timestamp_ms + 1)
        self.last_message_timestamp_ms = max(
            self.last_message_timestamp_ms,
            int(message.timestamp_ms or 1),
        )
        self.messages.append(message)
        self._changed(len(self.messages) - 1)
        estimate = int(self._estimator(message, raw_content))
        self._token_estimates.append(estimate)
        self._tokens_total += estimate
        accounting = self._account(message, estimate)
        self._accounting.append(accounting)
        self._add_account(accounting, 1)

    def prepend(self, messages: list[LLMMessage]) -> None:
        """Prepend hydrated prefix messages, adjusting the frozen boundary."""
        self.prepend_prepared(self.prepare_prefix(messages))

    def prepare_prefix(self, messages: list[LLMMessage]) -> ConversationHistory:
        """Prepare detached restored messages without touching the live suffix."""
        prepared = ConversationHistory(self._estimator)
        prepared.messages = messages
        prepared.ensure_timestamps()
        prepared.rebuild_token_cache()
        return prepared

    def prepend_prepared(self, prefix: ConversationHistory) -> None:
        """Install a prepared prefix and merge its accounting on the owner loop."""
        if not prefix.messages:
            # A completed/empty hydration callback means no older prefix will
            # be prepended. Do not leave an absolute pending boundary around
            # for a later unrelated append or skill restore.
            self.pending_hydration_frozen_prefix_count = 0
            return
        self.generation += 1
        self.messages = prefix.messages + self.messages
        self.frozen_count = min(
            len(self.messages),
            max(0, int(self.pending_hydration_frozen_prefix_count))
            + max(0, int(self.frozen_count)),
        )
        self.pending_hydration_frozen_prefix_count = 0
        self.last_message_timestamp_ms = max(self.last_message_timestamp_ms, prefix.last_message_timestamp_ms)
        self._token_estimates = prefix._token_estimates + self._token_estimates
        self._tokens_total += prefix._tokens_total
        self._accounting = prefix._accounting + self._accounting
        for category, row in self._ledger.items():
            earlier = prefix._ledger[category]
            sources = earlier["sources"].copy()
            sources.update(row["sources"])
            row["sources"] = sources
            row["tokens"] += earlier["tokens"]
            row["items"] += earlier["items"]
        self._changed(0)

    def replace_all(self, messages: list[LLMMessage]) -> None:
        previous = self.messages
        limit = min(max(0, int(self.frozen_count)), len(previous), len(messages))
        preserved_frozen = 0
        while preserved_frozen < limit and previous[preserved_frozen] is messages[preserved_frozen]:
            preserved_frozen += 1
        self.generation += 1
        self.messages = messages
        self.frozen_count = preserved_frozen
        self.ensure_timestamps()
        self.rebuild_token_cache()

    def clear(self) -> None:
        self.generation += 1
        self.messages.clear()
        self._changed(0)
        self.frozen_count = 0
        self.frozen_metadata_present = False
        self.pending_hydration_frozen_prefix_count = 0
        self.last_message_timestamp_ms = 0
        self._token_estimates.clear()
        self._tokens_total = 0
        self._accounting.clear()
        self._ledger = {key: {"tokens": 0, "items": 0, "sources": Counter()} for key in self._ledger}

    # ── derived state ──

    def ensure_timestamps(self) -> None:
        """Assign durable timestamps to messages inserted outside the append API."""
        current = max(
            (int(message.timestamp_ms or 0) for message in self.messages),
            default=self.last_message_timestamp_ms,
        )
        for message in self.messages:
            if message.timestamp_ms is None:
                current = max(current + 1, 1)
                message.timestamp_ms = current
            else:
                try:
                    message.timestamp_ms = max(1, int(message.timestamp_ms))
                except (TypeError, ValueError):
                    current = max(current + 1, 1)
                    message.timestamp_ms = current
            current = max(current, int(message.timestamp_ms or 1))
        self.last_message_timestamp_ms = max(self.last_message_timestamp_ms, current)

    def rebuild_token_cache(self, *, changed_from: int = 0) -> None:
        self._changed(changed_from)
        estimates = [int(self._estimator(message, message.content)) for message in self.messages[changed_from:]]
        self._tokens_total += sum(estimates) - sum(self._token_estimates[changed_from:])
        self._token_estimates[changed_from:] = estimates
        for entry in self._accounting[changed_from:]: self._add_account(entry, -1)
        entries = [self._account(message, estimate) for message, estimate in zip(self.messages[changed_from:], estimates)]
        self._accounting[changed_from:] = entries
        for entry in entries: self._add_account(entry, 1)

    def refresh_message_estimate(self, message: LLMMessage) -> None:
        index = next((i for i, stored in enumerate(self.messages) if stored is message), None)
        if index is None:
            return
        self._changed(index)
        estimate = int(self._estimator(message, message.content))
        self._tokens_total += estimate - self._token_estimates[index]
        self._token_estimates[index] = estimate
        previous = self._accounting[index]
        current = self._account(message, estimate)
        self._add_account(previous, -1)
        self._add_account(current, 1)
        self._accounting[index] = current

    def repair(self) -> int:
        """Repair dangling/orphan tool messages in place.

        Returns the number of placeholders inserted. When anything changed,
        the frozen provider prefix is reset because the serialized prompt
        changed.
        """
        repaired, inserted, dropped = repair_tool_messages(self.messages)
        if inserted or dropped:
            self.generation += 1
            self.messages = repaired
            self.frozen_count = 0
            self.rebuild_token_cache()
        return inserted

    def groups(self) -> list[list[LLMMessage]]:
        return group_messages(self.messages)

    def clone(self) -> "ConversationHistory":
        """Return an independent copy for branch-style agent runs.

        The estimator callback is shared by reference (it is a pure function),
        never deep-copied, so cloning never drags the owning builder along.
        """
        cloned = ConversationHistory(estimator=self._estimator)
        # Message envelopes contain many immutable scalar fields. Copy those
        # directly while deepcopy owns mutable provider/tool/media payloads.
        # Keep one memo across the graph, including subclasses and aliases.
        memo = {id(self.messages): cloned.messages}
        atomic = (str, int, float, bool, type(None))
        for message in self.messages:
            if type(message) is LLMMessage and id(message) not in memo:
                copied = object.__new__(LLMMessage)
                memo[id(message)] = copied
                copied.__dict__ = vars(message).copy()
                memo[id(vars(message))] = vars(copied)
                for key, value in vars(message).items():
                    if type(value) in atomic:
                        continue
                    if type(value) in (list, dict) and not value:
                        copied.__dict__[key] = memo.setdefault(id(value), value.copy())
                    else:
                        copied.__dict__[key] = deepcopy(value, memo)
            else:
                copied = deepcopy(message, memo)
            cloned.messages.append(copied)
        cloned.frozen_count = self.frozen_count
        cloned.generation = self.generation
        cloned.frozen_metadata_present = self.frozen_metadata_present
        cloned.pending_hydration_frozen_prefix_count = self.pending_hydration_frozen_prefix_count
        cloned.last_message_timestamp_ms = self.last_message_timestamp_ms
        cloned._token_estimates = list(self._token_estimates)
        cloned._tokens_total = self._tokens_total
        cloned._accounting = list(self._accounting)
        cloned._ledger = deepcopy(self._ledger)
        return cloned
