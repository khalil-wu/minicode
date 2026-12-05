"""Host-authenticated sender provenance capture for cross-thread delegations.

Mirrors Codex `codex-rs/core/src/agent/control/sender_context.rs`.
Only turn-input admission calls this, before queueing; ordinary tool results
(`call_id is not None`) and quoted `<codex_delegation>` text can NEVER
establish sender provenance. Unloaded senders are read through the host's
authenticated thread store with a 5s timeout, rejecting internal threads and
retaining zero tool output bytes (`TruncationPolicy::Bytes(0)`).
"""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping
import inspect
import logging
from typing import Any

from backend.agent.guardian.retained import (
    GuardianRetainedContext,
    GuardianRetainedSnapshot,
    RetainedMessage,
)
from backend.agent.guardian.sender_evidence import (
    GuardianSenderMessages,
    guardian_sender_exchanges,
)
from backend.async_cleanup import to_thread_cancel_safe
from backend.conversations.message_sources import parse_codex_delegation

logger = logging.getLogger(__name__)

STORAGE_READ_TIMEOUT_SECONDS = 5.0

ALLOWED_DELEGATION_TOOLS: frozenset[tuple[str, str]] = frozenset(
    {
        ("codex_app", "send_message_to_thread"),
        ("codex_tui", "send_message_to_thread"),
        ("codex_app", "create_thread"),
        ("cloud_threads", "send_message"),
    }
)

INTERNAL_THREAD_SOURCES: frozenset[str] = frozenset(
    {
        "subagent",
        "memory",
        "memory_consolidation",
        "guardian",
        "side_query",
        "extension",
        "internal",
        "system",
    }
)


def _extract_output_text(output: Any) -> str | None:
    if isinstance(output, str):
        return output
    if isinstance(output, Mapping):
        body = output.get("body", output)
        if isinstance(body, str):
            return body
        if isinstance(body, Mapping):
            text = body.get("text")
            if isinstance(text, str):
                return text
        if isinstance(body, list):
            chunks: list[str] = []
            for part in body:
                if isinstance(part, Mapping) and part.get("type") in {"input_text", "output_text", "text"}:
                    text = part.get("text")
                    if isinstance(text, str):
                        chunks.append(text)
            return "\n".join(chunks) if chunks else None
    return None


def parse_delegation_source_thread_id(
    text: str,
    *,
    receiver_thread_id: str,
) -> str | None:
    """Extract and validate sender thread ID from a `<codex_delegation>` envelope."""
    if not isinstance(text, str) or not text.strip():
        return None
    parsed = parse_codex_delegation(text)
    if parsed is None:
        return None
    source_id = parsed.source_thread_id.strip()
    if not source_id or source_id == str(receiver_thread_id or "").strip():
        return None
    return source_id


def _is_internal_thread(record: Any) -> bool:
    source = str(getattr(record, "thread_source", "") or "").strip().lower()
    if source in INTERNAL_THREAD_SOURCES or source.startswith(("memory", "guardian", "side_query", "subagent")):
        return True
    conv_type = str(getattr(record, "conversation_type", "") or "").strip().lower()
    if conv_type == "subagent":
        return True
    return False


def _reconstruct_retained_context_without_tool_outputs(record: Any) -> GuardianRetainedContext:
    """Reconstruct local user/assistant exchanges from stored history with zero tool outputs.

    Enforces Codex's `TruncationPolicy::Bytes(0)` rule: tool bodies can never
    serve as sender authorization evidence.
    """
    snapshot = getattr(record, "context_snapshot", None)
    if isinstance(snapshot, Mapping):
        raw_guardian = snapshot.get("guardian_evidence")
        if isinstance(raw_guardian, Mapping) and isinstance(raw_guardian.get("retained_context"), Mapping):
            try:
                return GuardianRetainedContext.from_checkpoint(dict(raw_guardian["retained_context"]))
            except Exception:
                logger.debug("Falling back to message reconstruction for sender %s", getattr(record, "id", ""))

    retained = GuardianRetainedContext()
    order = 0

    def _record_plain_text(role: str, content: Any, *, msg_id: str | None = None, turn_id: str = "") -> None:
        nonlocal order
        if not isinstance(content, str) or not content.strip():
            return
        if role == "user":
            retained.record_message(
                "user",
                RetainedMessage(turn_id=turn_id, message_id=msg_id, text=content, complete=True, origin="user"),
                acceptance_order=order,
                inherited=False,
            )
            order += 1
        elif role == "assistant":
            retained.record_message(
                "assistant",
                RetainedMessage(turn_id=turn_id, message_id=msg_id, text=content, complete=True, origin="agent"),
                acceptance_order=order,
                inherited=False,
            )
            order += 1

    _NON_HUMAN_ORIGINS = frozenset({"agent", "delegated", "system", "developer", "tool", "hook", "inherited"})
    _NON_HUMAN_SOURCES = frozenset({"codex_delegation", "agent", "delegated", "system", "developer", "tool", "hook"})

    def _is_non_human_user_record(item: Mapping[str, Any], text_value: Any) -> bool:
        for key in ("input_origin", "origin"):
            val = str(item.get(key) or "").strip().lower()
            if val in _NON_HUMAN_ORIGINS:
                return True
        source_val = str(item.get("source") or "").strip().lower()
        if source_val in _NON_HUMAN_SOURCES:
            return True
        if item.get("delegated_from") or item.get("source_thread_id") or item.get("inherited") is True:
            return True
        if isinstance(text_value, str) and parse_codex_delegation(text_value) is not None:
            return True
        return False

    history = snapshot.get("history") if isinstance(snapshot, Mapping) else None
    if isinstance(history, list) and history:
        for item in history:
            if not isinstance(item, Mapping):
                continue
            role = str(item.get("role") or "").strip().lower()
            # Explicitly drop tool/function outputs and non-local system/developer items.
            if role not in {"user", "assistant"}:
                continue
            content = item.get("content")
            if role == "user" and _is_non_human_user_record(item, content):
                continue
            if isinstance(content, str):
                _record_plain_text(role, content, msg_id=item.get("message_id"), turn_id=str(item.get("turn_id") or ""))
        return retained

    transcript = getattr(record, "transcript", None)
    if isinstance(transcript, list):
        for item in transcript:
            if not isinstance(item, Mapping):
                continue
            role = str(item.get("role") or "").strip().lower()
            if role not in {"user", "assistant"}:
                continue
            # Deliberately ignore `tool_calls`, `blocks` of type tool_call/tool_result, etc.
            raw_display = item.get("display_content") if role == "user" else None
            raw_content = item.get("content")
            text = raw_display if (isinstance(raw_display, str) and raw_display.strip()) else raw_content
            if role == "user" and (
                _is_non_human_user_record(item, raw_content)
                or _is_non_human_user_record(item, text)
            ):
                continue
            _record_plain_text(
                role,
                text,
                msg_id=str(item.get("id") or "") or None,
                turn_id=str(item.get("turn_id") or ""),
            )
    return retained


def _lookup_active_ws_context(source_thread_id: str) -> GuardianRetainedContext | GuardianRetainedSnapshot | None:
    """Check active in-memory WebSocket sessions for a live sender context."""
    try:
        from backend.api import _state
    except Exception:
        return None
    ws_manager = getattr(_state, "ws_manager", None)
    if ws_manager is None:
        return None
    iter_sessions = getattr(ws_manager, "iter_sessions", None)
    sessions = (
        list(iter_sessions())
        if callable(iter_sessions)
        else list(getattr(ws_manager, "_sessions", {}).values())
    )
    for session in sessions:
        if str(getattr(session, "active_conversation_id", "") or "") != source_thread_id:
            continue
        ctx_builder = getattr(session, "context_builder", None)
        evidence = getattr(ctx_builder, "guardian_evidence", None)
        if evidence is not None and hasattr(evidence, "retained"):
            return GuardianRetainedSnapshot.capture(evidence.retained)
    return None


ActiveContextLookup = Callable[
    [str],
    GuardianRetainedContext | GuardianRetainedSnapshot | None | Awaitable[GuardianRetainedContext | GuardianRetainedSnapshot | None],
]


async def capture_sender_user_messages(
    item: Mapping[str, Any],
    receiver_thread_id: str,
    *,
    active_context_lookup: ActiveContextLookup | None = None,
    repository: Any | None = None,
    storage_timeout_seconds: float = STORAGE_READ_TIMEOUT_SECONDS,
) -> GuardianSenderMessages | None:
    """Capture genuine sender user instructions for a host-delivered cross-thread delegation.

    Returns ``None`` if ``item`` is not a recognized host-delivered delegation
    (`type == "function_call_output"`, `id` present, `call_id is None`, and
    `(namespace, name)` in `ALLOWED_DELEGATION_TOOLS`).
    Recognized deliveries ALWAYS return a ``GuardianSenderMessages`` fragment,
    even when provenance is unavailable.
    """
    if not isinstance(item, Mapping):
        return None
    if item.get("type") != "function_call_output":
        return None
    delivery_id = item.get("id")
    if not isinstance(delivery_id, str) or not delivery_id.strip():
        return None
    # Ordinary tool call results ALWAYS carry a non-None call_id and must NEVER
    # establish sender provenance (`sender_context.rs:25`).
    if item.get("call_id") is not None:
        return None
    namespace = str(item.get("namespace") or "").strip()
    name = str(item.get("name") or "").strip()
    if (namespace, name) not in ALLOWED_DELEGATION_TOOLS:
        return None

    output_text = _extract_output_text(item.get("output"))
    source_thread_id = (
        parse_delegation_source_thread_id(output_text, receiver_thread_id=receiver_thread_id)
        if output_text is not None
        else None
    )

    from_storage = False
    exchanges = ()

    if source_thread_id is not None:
        retained: GuardianRetainedContext | GuardianRetainedSnapshot | None = None
        lookup = active_context_lookup if active_context_lookup is not None else _lookup_active_ws_context
        try:
            candidate = lookup(source_thread_id)
            if inspect.isawaitable(candidate):
                candidate = await candidate
            retained = candidate
        except Exception:
            logger.debug("Active sender context lookup failed for %s", source_thread_id, exc_info=True)
            retained = None

        if retained is None:
            repo = repository
            if repo is None:
                try:
                    from backend.conversations.repository import ConversationRepository

                    repo = ConversationRepository()
                except Exception:
                    repo = None
            if repo is not None:
                try:
                    stored = await asyncio.wait_for(
                        to_thread_cancel_safe(repo.get_conversation, source_thread_id),
                        timeout=max(0.05, float(storage_timeout_seconds)),
                    )
                except (asyncio.TimeoutError, Exception):
                    stored = None
                if (
                    stored is not None
                    and str(getattr(stored, "id", "") or "") == source_thread_id
                    and not _is_internal_thread(stored)
                ):
                    from_storage = True
                    retained = _reconstruct_retained_context_without_tool_outputs(stored)

        if retained is not None:
            exchanges = guardian_sender_exchanges(retained)

    return GuardianSenderMessages(
        source=source_thread_id,
        delivery=delivery_id,
        from_storage=from_storage,
        messages=exchanges,
    )
