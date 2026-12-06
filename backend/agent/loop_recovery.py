"""Recovery orchestration extracted from the main agent loop."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from typing import Any

from backend.agent.context import CompactionNoopError, ContextBuilder
from backend.agent.error_withholding import RecoveryStrategy, is_media_size_error
from backend.agent.message import AgentEvent
from backend.agent.recovery_controller import (
    RecoveryController,
    RecoveryDependencies,
    RecoveryProfile,
)
from backend.agent.state import AgentState
from backend.feature_flags import feature_enabled
from backend.llm.base import LLMMessage, ToolCallEvent, UsageInfo
from backend.llm.errors import (
    RESPONSES_CONTENT_FILTER_INCOMPLETE_CODE,
    is_responses_content_filter_incomplete_text,
)


logger = logging.getLogger(__name__)
RecoveryOperation = Callable[[AgentState, ContextBuilder], Awaitable[bool]]

# Bundled recovery guidance matching Codex `prompts/src/model_messages.rs:63-64,277-284`
# and `core/src/context/content_filter_guidance.rs:12-31`.
DEFAULT_CONTENT_FILTER_GUIDANCE = (
    "Your previous response was blocked by a content filter. "
    "Do not treat this as a transient failure or try to reproduce or work around "
    "the blocked content through repeated attempts, altered formatting, splitting, "
    "encoding, tools, subagents, or later wakes. "
    "Briefly explain the limitation and offer a permitted alternative. "
    "Continue unrelated authorized work."
)
MAX_CONTENT_FILTER_GUIDANCE_BYTES = 512
CONTENT_FILTER_GUIDANCE_CONTENT_KIND = "generic.content_filter_guidance"
CONTENT_FILTER_GUIDANCE_START_MARKER = "<content_filter_guidance>"
CONTENT_FILTER_GUIDANCE_END_MARKER = "</content_filter_guidance>"


def resolve_content_filter_guidance(context_or_messages: Any = None) -> str:
    """Resolve model-owned content-filter guidance or fall back to bundled text.

    Matches Codex `ResolvedModelMessages::content_filter_guidance`: empty/blank
    values or overrides exceeding 512 UTF-8 bytes fall back without truncation.
    """
    model_messages: Any = None
    if isinstance(context_or_messages, Mapping):
        model_messages = context_or_messages
    elif context_or_messages is not None:
        captured = getattr(context_or_messages, "_captured_prompt_model_messages", None)
        if callable(captured):
            try:
                model_messages, _ = captured()
            except Exception:
                model_messages = None
        if model_messages is None:
            llm = getattr(context_or_messages, "_llm", None)
            settings = getattr(llm, "_settings", None)
            model_messages = getattr(settings, "model_messages", None)
    if isinstance(model_messages, Mapping):
        override = model_messages.get("content_filter_guidance")
        if (
            isinstance(override, str)
            and override.strip()
            and len(override.encode("utf-8")) <= MAX_CONTENT_FILTER_GUIDANCE_BYTES
        ):
            return override
    return DEFAULT_CONTENT_FILTER_GUIDANCE


def format_content_filter_guidance(guidance_text: str) -> str:
    """Wrap resolved guidance with Codex's `ContentFilterGuidance` markers."""
    return (
        f"{CONTENT_FILTER_GUIDANCE_START_MARKER}\n"
        f"{guidance_text}\n"
        f"{CONTENT_FILTER_GUIDANCE_END_MARKER}"
    )


def is_recoverable_content_filter_incomplete(
    classification: Any,
    error_content: str = "",
    raw: Any = None,
) -> bool:
    """Whether an error is the specific Responses `response.incomplete` content_filter.

    Distinguishes Codex `ApiError::ContentFilter` (bounded retry with safety
    guidance) from terminal policy denials (400/403, `content_policy_violation`,
    `Content Exists Risk`, etc.).
    """
    if isinstance(raw, Mapping):
        code = str(raw.get("provider_error_code") or "").strip().lower()
        if code == RESPONSES_CONTENT_FILTER_INCOMPLETE_CODE:
            return True
        if (
            str(raw.get("event_type") or "").strip().lower() == "response.incomplete"
            and str(raw.get("finish_reason") or "").strip().lower() == "content_filter"
        ):
            return True
    if str(getattr(classification, "provider_error_type", "") or "") != "content_filter":
        return False
    if not getattr(classification, "fatal", True) and bool(
        getattr(classification, "retryable", False)
    ):
        return True
    return is_responses_content_filter_incomplete_text(error_content)


def record_content_filter_guidance(state: Any, context: Any) -> LLMMessage | None:
    """Append Codex's developer-role `ContentFilterGuidance` message to context."""
    append_developer = getattr(context, "append_developer_context", None)
    if not callable(append_developer):
        return None
    guidance_text = resolve_content_filter_guidance(context)
    rendered = format_content_filter_guidance(guidance_text)
    metadata = {"source": "harness"}
    append_developer(
        rendered,
        content_kind=CONTENT_FILTER_GUIDANCE_CONTENT_KIND,
        content_metadata=metadata,
    )
    mark_transition = getattr(state, "mark_transition", None)
    if callable(mark_transition):
        mark_transition("content_filter_guidance_injected")
    history = getattr(context, "_history", None)
    if isinstance(history, list) and history:
        last = history[-1]
        if (
            isinstance(last, LLMMessage)
            and last.role == "developer"
            and last.content == rendered
        ):
            return last
    return LLMMessage(
        role="developer",
        content=rendered,
        content_kind=CONTENT_FILTER_GUIDANCE_CONTENT_KIND,
        content_metadata=metadata,
    )


async def inject_content_filter_guidance(
    state: AgentState,
    context: ContextBuilder,
) -> bool:
    """Async recovery strategy that injects bounded safety guidance."""
    return record_content_filter_guidance(state, context) is not None


async def emergency_compact(state: AgentState, context: ContextBuilder) -> bool:
    """Rewrite oversized history using the context builder's full compaction path."""
    summary = await context.full_compact(restore_state=state)
    if summary:
        logger.info("[ErrorWithholding] Emergency compaction succeeded")
    return bool(summary) or (isinstance(context, ContextBuilder) and context.token_budget_enabled)


async def strip_historical_media(state: AgentState, context: ContextBuilder) -> bool:
    """Remove old image/PDF payloads after a provider media-size rejection."""
    stats = context.strip_historical_media(keep_recent_user_turns=1)
    stripped = stats["images"] + stats["documents"]
    if stripped <= 0:
        return False
    state.mark_transition(
        "media_size_strip",
        images=stats["images"],
        documents=stats["documents"],
        messages=stats["messages"],
    )
    return True


async def quarantine_external_web_results(state: AgentState, context: ContextBuilder) -> bool:
    """Isolate the latest external web batch after a content-filter rejection."""
    changed = context.quarantine_latest_external_web_results()
    if changed <= 0:
        return False
    state.mark_transition("content_filter_web_quarantine", results=changed)
    return True


async def try_error_withholding_recovery(
    *,
    error_controller: Any,
    classification: Any,
    error_content: str,
    state: AgentState,
    context: ContextBuilder,
    compact: RecoveryOperation,
    strip_media: RecoveryOperation,
    quarantine_web: RecoveryOperation = quarantine_external_web_results,
    inject_guidance: RecoveryOperation = inject_content_filter_guidance,
) -> bool:
    """Try bounded context recovery before exposing a provider error."""
    content_filter = str(classification.provider_error_type or "") == "content_filter"
    recoverable_content_filter = is_recoverable_content_filter_incomplete(
        classification, error_content
    )
    withhold_type = "content_filter" if content_filter else classification.error_type
    if not error_controller.is_withholdable(withhold_type, error_content):
        return False

    strategies: list[RecoveryStrategy] = []
    media_size = (
        str(classification.error_type or "") == "media_size"
        or is_media_size_error(error_content)
        or is_media_size_error(classification.error_type)
    )
    if content_filter:
        strategies.append(
            RecoveryStrategy(
                "quarantine_external_web_results",
                "Remove the latest rejected web batch and retry with a different source",
                lambda: quarantine_web(state, context),
            )
        )
        if recoverable_content_filter:
            strategies.append(
                RecoveryStrategy(
                    "inject_content_filter_guidance",
                    "Record bounded safety guidance before continuing after content_filter incomplete",
                    lambda: inject_guidance(state, context),
                )
            )
    else:
        if not feature_enabled("reactive_compact", True):
            return False
        if state.reactive_compaction_attempted:
            return False
        state.reactive_compaction_attempted = True
    if media_size:
        strategies.append(
            RecoveryStrategy(
                "strip_historical_media",
                "Remove historical image/PDF attachments after media-size rejection",
                lambda: strip_media(state, context),
            )
        )
    if not content_filter:
        strategies.append(
            RecoveryStrategy(
                "emergency_compact",
                "Emergency compaction to reduce context size",
                lambda: compact(state, context),
            )
        )

    withheld = error_controller.withhold(
        error_content,
        "media_size" if media_size and not content_filter else withhold_type,
        strategies=strategies,
    )
    for strategy in withheld.recovery_strategies:
        try:
            # Strategies above are already bound to this state/context. Passing
            # them again raises TypeError, which used to be swallowed as a
            # failed recovery and made every withholding path silently fail.
            recovered = await strategy.try_recover()
            error_controller.record_recovery(strategy.name, recovered)
            if recovered:
                state.mark_transition(
                    f"recovered_{strategy.name}",
                    error_type="media_size" if media_size and not content_filter else withhold_type,
                )
                error_controller.clear()
                return True
        except CompactionNoopError as exc:
            error_controller.record_recovery(strategy.name, False, str(exc))
    error_controller.clear()
    return False


async def degrade_and_finish(
    *,
    state: AgentState,
    context: ContextBuilder,
    usage: UsageInfo,
    stream_text: Any,
    full_text: str,
    pending_tool_calls: list[ToolCallEvent],
    profile: RecoveryProfile,
    dependencies: RecoveryDependencies,
) -> AsyncIterator[AgentEvent]:
    controller = RecoveryController(
        state=state,
        ctx=context,
        dependencies=dependencies,
    )
    async for event in controller.finish(
        usage=usage,
        stream_text=stream_text,
        full_text=full_text,
        pending_tool_calls=pending_tool_calls,
        profile=profile,
    ):
        yield event
