"""
LLM 适配层抽象基类（DESIGN.md §一 架构图 LLM Adapter）。

定义了：
  - StreamEvent: 流式事件类型（text_chunk / tool_call / done / error）
  - LLMMessage: 统一消息格式
  - LLMAdapter: 抽象基类
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import math
import random
import re
import time
from copy import deepcopy
from abc import ABC, abstractmethod
from collections.abc import Awaitable, Callable, Mapping
from contextvars import ContextVar
from dataclasses import dataclass, field, replace
from enum import Enum
from typing import Any, AsyncIterator, TypeVar, cast

from backend.llm.provider_contracts import ProviderAdapterSpec
from uuid import uuid4
from backend.llm.annotated_content import AnnotatedContent

from backend.agent.lifecycle_errors import LifecycleStaleError
from backend.agent.provider_lifecycle import (
    LIFECYCLE_RUNTIME_METADATA_KEY,
    ProviderLifecycleRuntime,
)
from backend.llm.errors import (
    classify_llm_error,
    retry_after_seconds,
)
from backend.llm.provider_contracts import ReasoningPolicy
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.llm.native_compaction import NATIVE_COMPACTION_TYPE
from backend.llm.responses_input import (
    _responses_function_call_input_item,
    _responses_function_call_output_item,
)

logger = logging.getLogger(__name__)
_SideResult = TypeVar("_SideResult")
# Set only by an owned generation interceptor, never by request metadata.
capture_response_items: ContextVar[bool] = ContextVar("capture_response_items", default=False)


_REQUEST_METADATA_KEY_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
_SENSITIVE_REQUEST_METADATA_KEY_RE = re.compile(
    r"(api[_-]?key|authorization|cookie|credential|password|secret|token)",
    re.IGNORECASE,
)
_REQUEST_METADATA_MAX_PAIRS = 16
_REQUEST_METADATA_MAX_VALUE_CHARS = 512
_LOCAL_REQUEST_METADATA_KEYS = {
    "_source_responses_metadata",
    "_responses_steer_wake",
    "_concurrent_reasoning_summaries",
    "internal_session_source",
    "parent_response_id",
    "prompt_cache_skip_write",
    "traceparent",
    "tracestate",
    # Prompt-cache fork fields are fixed, hash-only diagnostics produced by
    # the loop. They must survive the general 16-pair trace budget even when
    # a child request also carries the full canonical routing projection.
    "prompt_cache_fork_status",
    "prompt_cache_fork_stable_prefix",
    "prompt_cache_parent_stable_hash",
    "prompt_cache_child_stable_hash",
    "prompt_cache_parent_tools_hash",
    "prompt_cache_child_tools_hash",
    LIFECYCLE_RUNTIME_METADATA_KEY,
}
# Auxiliary requests share Codex's 200ms exponential retry clock. Explicit
# operation options own their budget; compaction retains five stream retries.
_SIDE_QUERY_MAX_RETRIES = 3
_SIDE_QUERY_OPERATION_MAX_RETRIES = {
    # Compaction owns its complete retry budget here. Five retries cover the
    # observed 12-second 429 window without an outer loop multiplying calls.
    "compact": 5,
}
_SIDE_QUERY_BASE_DELAY_SECONDS = 0.2
# Auxiliary calls are not streamed, so the agent loop's per-event watchdog
# (provider_stream_wait) never sees them, and the raw HTTP clients run with
# timeout=None because stream liveness is owned by that watchdog. Without a
# bound here a half-open connection during compaction wedges the turn with no
# event and no recovery. Matches the default stream idle budget.
_SIDE_QUERY_ATTEMPT_TIMEOUT_SECONDS = 300.0


def resolve_provider_lifecycle_runtime(
    metadata: dict[str, Any] | None,
) -> ProviderLifecycleRuntime | None:
    if isinstance(metadata, dict):
        runtime = metadata.get(LIFECYCLE_RUNTIME_METADATA_KEY)
        if runtime is not None:
            return cast(ProviderLifecycleRuntime, runtime)
    return None


async def emit_provider_lifecycle_request(
    metadata: dict[str, Any] | None,
    payload: Any,
) -> Any:
    """Apply the session lifecycle request hook at the real wire boundary.

    The payload is provider-specific (after messages, tool schemas, and
    adapter options have been assembled).  Keeping this helper next to the
    header/response hooks prevents the orchestration loop from firing a
    second, generic pre-request event that extensions could mistake for the
    actual HTTP/SDK request.
    """

    runner = resolve_provider_lifecycle_runtime(metadata)
    emit_request = getattr(runner, "emit_before_provider_request", None)
    if not callable(emit_request):
        return payload
    # The extension runner is present even with no request handlers. Keep its
    # generation check, but only detach nested request data for actual hooks.
    has_handlers = getattr(runner, "has_handlers", None)
    hook_payload = payload if callable(has_handlers) and not has_handlers("before_provider_request") else deepcopy(payload)
    try:
        value = await emit_request(hook_payload)
    except LifecycleStaleError:
        # A stale runtime is a host lifecycle violation, not an ordinary
        # extension-handler failure.  Pi prevents old contexts from issuing
        # any post-reload side effect; silently sending the unhooked request
        # would let a captured generation continue on the wire.
        raise
    except Exception:
        logger.debug("Provider lifecycle request hook failed", exc_info=True)
        return payload
    if value is None:
        return hook_payload
    if isinstance(payload, dict):
        if not isinstance(value, Mapping):
            raise TypeError(
                "before_provider_request must return a mapping for this provider request"
            )
        return dict(value)
    return value


async def emit_provider_lifecycle_headers(
    metadata: dict[str, Any] | None,
    headers: dict[str, Any],
    *,
    omit_value: Any = None,
) -> dict[str, Any]:
    """Apply the session lifecycle header hook at the real wire boundary."""

    runner = resolve_provider_lifecycle_runtime(metadata)
    emit_headers = getattr(runner, "emit_before_provider_headers", None)
    if not callable(emit_headers):
        return headers
    working_headers = dict(headers)
    try:
        # Pi's runner contract is in-place: handlers mutate the supplied
        # object and their return value is intentionally ignored.
        await emit_headers(working_headers)
    except LifecycleStaleError:
        raise
    except Exception:
        logger.debug("Provider lifecycle header hook failed", exc_info=True)
        return headers
    # Pi treats null header values as deletion markers.  Raw HTTP transports
    # implement deletion by dropping the key; the official SDKs expose an
    # ``omit`` sentinel so their default header merge cannot resurrect it.
    deleted = {
        str(key).strip().casefold()
        for key, value in working_headers.items()
        if value is None and str(key).strip()
    }
    resolved: dict[str, Any] = {}
    emitted_deletions: set[str] = set()
    for raw_key, value in working_headers.items():
        key = str(raw_key).strip()
        if not key:
            continue
        normalized = key.casefold()
        if normalized in deleted:
            if omit_value is not None and normalized not in emitted_deletions:
                resolved[key] = omit_value
                emitted_deletions.add(normalized)
            continue
        if value is None:
            continue
        resolved[key] = str(value)
    return resolved


async def emit_provider_lifecycle_response(
    metadata: dict[str, Any] | None,
    status: int,
    headers: Any = None,
) -> None:
    """Notify the session lifecycle after provider response headers arrive."""

    runner = resolve_provider_lifecycle_runtime(metadata)
    emit_response = getattr(runner, "emit_after_provider_response", None)
    if not callable(emit_response):
        return
    try:
        await emit_response(
            int(status),
            dict(headers or {}) if hasattr(headers, "items") else {},
        )
    except LifecycleStaleError:
        raise
    except Exception:
        logger.debug("Provider lifecycle response hook failed", exc_info=True)


def sanitize_llm_request_metadata(metadata: dict[str, Any] | None) -> dict[str, str]:
    """Return provider-safe request metadata.

    Provider request metadata is useful for trace correlation, but it must stay
    small and non-secret. Keep only short scalar values with conservative keys.
    """
    if not isinstance(metadata, dict):
        return {}

    clean: dict[str, str] = {}
    for raw_key, raw_value in metadata.items():
        if len(clean) >= _REQUEST_METADATA_MAX_PAIRS:
            break
        key = str(raw_key or "").strip()
        if not key or not _REQUEST_METADATA_KEY_RE.fullmatch(key):
            continue
        if key in _LOCAL_REQUEST_METADATA_KEYS:
            continue
        if _SENSITIVE_REQUEST_METADATA_KEY_RE.search(key):
            continue
        if raw_value is None or isinstance(raw_value, (dict, list, tuple, set)):
            continue
        if isinstance(raw_value, bool):
            value = "true" if raw_value else "false"
        elif isinstance(raw_value, (str, int, float)):
            value = str(raw_value)
        else:
            continue
        value = value.strip()
        if not value:
            continue
        clean[key] = value[:_REQUEST_METADATA_MAX_VALUE_CHARS]
    return clean


def _stream_chat_accepts_metadata(stream_chat: Any) -> bool:
    try:
        signature = inspect.signature(stream_chat)
    except (TypeError, ValueError):
        return False
    for param in signature.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD:
            return True
    return "metadata" in signature.parameters


def stream_chat_with_request_metadata(
    adapter: Any,
    messages: list["LLMMessage"],
    tools: list[dict[str, Any]] | None = None,
    metadata: dict[str, Any] | None = None,
) -> AsyncIterator["StreamEvent"]:
    """Call stream_chat with request metadata only when the adapter supports it."""
    request_metadata: dict[str, Any] = sanitize_llm_request_metadata(metadata)
    if isinstance(metadata, dict):
        for key in _LOCAL_REQUEST_METADATA_KEYS:
            if key in metadata:
                request_metadata[key] = metadata[key]
    stream_chat = getattr(adapter, "stream_chat")
    if request_metadata and _stream_chat_accepts_metadata(stream_chat):
        return stream_chat(messages, tools=tools, metadata=request_metadata)
    return stream_chat(messages, tools=tools)


async def safe_stream_chat_with_request_metadata(
    adapter: Any,
    messages: list["LLMMessage"],
    tools: list[dict[str, Any]] | None = None,
    metadata: dict[str, Any] | None = None,
) -> AsyncIterator["StreamEvent"]:
    """Normalize adapter exceptions into the loop's normal ERROR event.

    Adapters normally translate transport failures themselves, but third-party
    adapters and lightweight test providers can raise while opening or
    iterating a stream. Letting those exceptions escape the loop bypasses the
    bounded stream-retry ladder. This wrapper preserves cancellation and turns
    every other exception into one classified ERROR event, keeping retry,
    telemetry, and terminalization in a single path.
    """

    stream: AsyncIterator[StreamEvent] | None = None
    try:
        stream = stream_chat_with_request_metadata(adapter, messages, tools, metadata)
        async for event in stream:
            yield event
    except asyncio.CancelledError:
        raise
    except LifecycleStaleError:
        # A stale lifecycle capability is a MiniCode-internal generation
        # mismatch, not a provider failure. The adapters re-raise it on purpose;
        # normalizing it here would erase the distinction and let the stream
        # retry ladder treat an obsolete extension as a flaky model. The agent
        # runtime's own boundary (``fail_provider_runtime``) logs the traceback
        # and terminalizes the turn as a runtime error.
        raise
    except Exception as exc:  # noqa: BLE001 - normalize provider boundary failures
        # Provider exceptions can embed request headers, query parameters, or
        # gateway response bodies. Classify from the original exception, but
        # only log/emit the shared redacted diagnostic.
        from backend.llm.errors import (
            classify_llm_error,
            llm_error_raw,
            sanitize_llm_error_message,
        )

        classification = classify_llm_error(exc)
        safe_error = sanitize_llm_error_message(exc, classification)
        logger.warning(
            "Provider stream raised; converting to ERROR event: %s (%s)",
            safe_error,
            type(exc).__name__,
        )
        # The normalized ERROR event must carry the same diagnostics an adapter
        # emits: provider_stream_error_event classifies and schedules retries
        # from status_code / provider_error_code / provider_error_schema_type
        # and honours the server's Retry-After.
        raw = llm_error_raw(exc, str(getattr(adapter, "_provider_id", "") or "unknown"))
        yield StreamEvent(
            type=StreamEventType.ERROR,
            content=safe_error,
            raw=raw,
        )
    finally:
        close = getattr(stream, "aclose", None) if stream is not None else None
        if callable(close):
            try:
                await close()
            except Exception:
                logger.debug("Provider stream cleanup failed", exc_info=True)


class StreamEventType(Enum):
    """流式事件类型。"""

    TEXT_CHUNK = "text_chunk"  # 文本片段
    THINKING_CHUNK = "thinking_delta"
    IMAGE_CHUNK = "image_chunk"  # 图片内容块（base64）
    PROVIDER_ACTIVITY = "provider_activity"  # Provider 托管工具的有意义进度
    TRANSPORT_ACTIVITY = "transport_activity"  # A received frame with no public model content.
    TOOL_CALL_START = "tool_call_start"  # 工具块开始（id+name 已知，args 未完成）
    TOOL_CALL_DELTA = "tool_call_delta"  # 工具参数 JSON 片段
    TOOL_CALL = "tool_call"  # 工具调用请求（完整参数）
    USAGE = "usage"  # Cumulative usage reported before the terminal frame.
    RATE_LIMITS = "rate_limits"  # Native Responses rate-limit snapshot.
    SERVER_REASONING_INCLUDED = "server_reasoning_included"  # Context counts include retained reasoning.
    DONE = "done"  # 生成完毕
    ERROR = "error"  # 错误


@dataclass
class ToolCallStartEvent:
    """工具调用开始事件（参数尚未完成）。"""

    id: str
    name: str
    index: int = 0
    native_namespace: str = ""
    native_name: str = ""


@dataclass
class ToolCallDeltaEvent:
    """工具调用参数增量事件。"""

    id: str
    partial_arguments: str


@dataclass
class ProviderActivityEvent:
    """User-meaningful lifecycle for a provider-managed operation.

    These operations (hosted web/file search, code execution, image generation,
    MCP, and similar server tools) are executed by the provider rather than by
    MiniCode's local ToolExecutor.  They therefore must not be represented as a
    normal TOOL_CALL, which would execute them a second time.  A stable activity
    id lets the frontend replace a running row with its terminal state instead
    of appending low-information lifecycle noise.
    """

    id: str
    kind: str
    name: str
    status: str
    message: str
    detail: str = ""
    count: int | None = None


@dataclass
class ToolCallEvent:
    """工具调用事件数据（完整参数）。"""

    id: str  # 工具调用 ID（用于结果关联）
    name: str  # 工具名称
    arguments: dict[str, Any]  # 工具参数
    # A parser recovered malformed provider JSON.  It remains in history so the
    # provider's tool-call protocol stays balanced, but it must never execute.
    arguments_repaired: bool = False
    duplicate_id: bool = False
    # A tool-specific argument normalizer rejected the provider payload. Keep
    # the reason on the typed event so history validation and execution share
    # one immutable-by-convention record instead of attaching a private
    # attribute dynamically.
    prepare_arguments_error: str = ""
    native_type: str = ""
    native_namespace: str = ""
    native_name: str = ""
    # Source distinguishes an absent encryption marker from an explicit empty
    # list: only the latter declares plaintext direct collaboration arguments.
    encrypted_function_args: list[str] | None = None


@dataclass
class UsageInfo:
    """Token 用量信息。"""

    input_tokens: int = 0
    output_tokens: int = 0
    cache_creation_input_tokens: int = 0
    cache_read_input_tokens: int = 0
    cache_deleted_input_tokens: int = 0
    # Diagnostic subset reported by reasoning models. Providers normally count
    # this inside output_tokens, so total_tokens intentionally does not add it.
    reasoning_output_tokens: int = 0
    # Constructor inputs accept the wire convention. __post_init__ converts
    # input_tokens to the complete prompt so every stored UsageInfo agrees.
    input_includes_cache_read: bool = True
    # OpenAI reports cache writes as a classification inside input_tokens,
    # while Anthropic/Pi report them as an additional counter.
    input_includes_cache_write: bool = True
    # Provider-neutral normalized prompt accounting. Adapters populate these
    # per request so mixed-provider turn aggregation never has to combine
    # incompatible booleans.
    ordinary_input_tokens: int = 0
    prompt_cache_total_tokens: int = 0
    # A request is priced before aggregation. None remains unknown; zero is free.
    cost_usd: float | None = None
    # Authoritative server-reported rollout budget units (Codex TokenUsage::codex_rollout_budget_units).
    codex_rollout_budget_units: float | int | None = None

    def __post_init__(self) -> None:
        ordinary = self.normalized_ordinary_input_tokens
        total = self.normalized_prompt_cache_total_tokens
        self.input_tokens = total
        self.ordinary_input_tokens = ordinary
        self.prompt_cache_total_tokens = total
        self.input_includes_cache_read = True
        self.input_includes_cache_write = True

    @property
    def total_tokens(self) -> int:
        # Every provider uses complete prompt input after normalization.
        return self.input_tokens + self.output_tokens

    @property
    def billable_tokens(self) -> int:
        """Tokens that actually cost something this turn.

        ``input_tokens`` counts the whole prompt on every request, and an agent
        turn resends its context each iteration, so summing it across a turn
        measures traffic rather than cost: a 50k context over 60 iterations
        reads as 3M tokens while the real context never left 50k. Cached prefix
        reads are the part being resent, so excluding them leaves new input plus
        generated output — the same shape as Codex's `r`non_cached_input``
        rollout budget.

        Only subtract cache reads when they are actually part of ``input_tokens``
        (OpenAI). For Anthropic, cache reads are reported separately, so
        subtracting them would under-count billable input.
        """
        ordinary = self.normalized_ordinary_input_tokens
        cache_write = max(0, self.cache_creation_input_tokens)
        return ordinary + cache_write + max(0, self.output_tokens)

    @property
    def normalized_ordinary_input_tokens(self) -> int:
        if self.ordinary_input_tokens > 0:
            return max(0, self.ordinary_input_tokens)
        if self.prompt_cache_total_tokens > 0:
            return max(
                0,
                self.prompt_cache_total_tokens
                - max(0, self.cache_read_input_tokens)
                - max(0, self.cache_creation_input_tokens),
            )
        ordinary = max(0, self.input_tokens)
        if self.input_includes_cache_read:
            ordinary -= min(max(0, self.cache_read_input_tokens), ordinary)
        if self.input_includes_cache_write:
            ordinary -= min(max(0, self.cache_creation_input_tokens), ordinary)
        return max(0, ordinary)

    @property
    def normalized_prompt_cache_total_tokens(self) -> int:
        if self.prompt_cache_total_tokens > 0:
            return max(0, self.prompt_cache_total_tokens)
        total = self.normalized_ordinary_input_tokens
        total += max(0, self.cache_read_input_tokens)
        total += max(0, self.cache_creation_input_tokens)
        return total


def _normalize_usage_int(value: Any) -> int:
    """Normalize an untrusted provider counter at the adapter boundary."""
    if isinstance(value, bool) or value is None:
        return 0
    if isinstance(value, int):
        return value if value >= 0 else 0
    if isinstance(value, float):
        return (
            int(value)
            if math.isfinite(value) and value >= 0 and value.is_integer()
            else 0
        )
    if isinstance(value, str):
        stripped = value.strip()
        return int(stripped) if stripped.isascii() and stripped.isdecimal() else 0
    return 0


def _normalize_usage_cost(value: Any) -> float | None:
    """Normalize an optional provider-reported cost without raising."""
    if value is None or isinstance(value, bool):
        return None
    try:
        parsed = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return parsed if math.isfinite(parsed) and parsed >= 0 else None


@dataclass(frozen=True, slots=True)
class SideQueryOptions:
    """Execution policy for one auxiliary model call.

    Side queries are intentionally separate from the main agent stream.  The
    caller names the operation, adapters resolve their provider-specific small
    model, and optional reasoning/cache features are disabled explicitly.
    """

    operation: str
    # Pi gives each standalone auxiliary request its own session identity.
    # Keeping it on this immutable options object makes bounded retries reuse
    # the same request identity instead of generating a new one per attempt.
    session_id: str = field(default_factory=lambda: str(uuid4()))
    thread_id: str = ""
    turn_id: str = ""
    max_tokens: int | None = None
    model_override: str | None = None
    use_small_fast_model: bool = False
    disable_reasoning: bool = False
    enable_prompt_cache: bool = True
    preserve_whitespace: bool = False
    hosted_web_search: bool = False
    web_search_external_web_access: bool = True
    web_search_indexed_web_access: bool | None = None
    web_search_allowed_domains: tuple[str, ...] = ()
    web_search_blocked_domains: tuple[str, ...] = ()
    web_search_context_size: str | None = None
    web_search_user_location: dict[str, Any] | None = None
    web_search_content_types: tuple[str, ...] = ()
    output_schema: dict[str, Any] | None = None
    output_schema_name: str = "minicode_output_schema"
    # Per-attempt liveness bound. None uses the module default; 0 disables it.
    attempt_timeout_seconds: float | None = None
    # Number of retries owned by this auxiliary operation.  ``None`` keeps the
    # normal side-query default; callers such as compaction can request a
    # smaller, operation-specific budget without nesting another retry policy.
    max_retries: int | None = None
    query_source: str = ""
    source_responses_metadata: Mapping[str, Any] | None = None
    source_window_id: str | None = None
    source_subagent_header: str | None = None


@dataclass(slots=True)
class LLMTurnContext:
    """Explicit accounting and lifecycle owner for provider calls in one turn."""

    usage: UsageInfo = field(default_factory=lambda: UsageInfo(cost_usd=0.0))
    side_call_records: list[dict[str, Any]] = field(default_factory=list)
    cost_session_id: str = ""
    lifecycle_runtime: Any | None = None

    def request_metadata(self) -> dict[str, Any]:
        if self.lifecycle_runtime is None:
            return {}
        return {LIFECYCLE_RUNTIME_METADATA_KEY: self.lifecycle_runtime}


@dataclass(slots=True)
class LLMSideCallContext:
    """One auxiliary request and its owning turn, passed through adapters."""

    options: SideQueryOptions
    record: dict[str, Any]
    turn: LLMTurnContext | None = None

    def request_metadata(self) -> dict[str, Any]:
        metadata = self.turn.request_metadata() if self.turn is not None else {}
        if self.options.source_responses_metadata is not None:
            metadata.update({
                "session_id": self.options.session_id,
                "thread_id": self.options.thread_id,
                "turn_id": self.options.turn_id,
                "query_source": self.options.query_source,
                "_source_responses_metadata": dict(self.options.source_responses_metadata),
            })
        return metadata


@dataclass
class StreamEvent:
    """
    LLM 流式返回的统一事件格式。

    根据 type 读取对应字段：
    - TEXT_CHUNK: content 为文本片段
    - IMAGE_CHUNK: image_data (base64), image_media_type
    - TOOL_CALL: tool_calls 列表
    - DONE: usage 用量信息
    - ERROR: content 为错误描述
    """

    type: StreamEventType
    content: str = ""
    tool_calls: list[ToolCallEvent] = field(default_factory=list)
    tool_call_start: ToolCallStartEvent | None = None
    tool_call_delta: ToolCallDeltaEvent | None = None
    provider_activity: ProviderActivityEvent | None = None
    # True when this TOOL_CALL event contains the final, complete batch for the
    # assistant message. Adapters may emit earlier TOOL_CALL events with
    # tool_calls_final=False as individual tool_use blocks become complete.
    tool_calls_final: bool = True
    usage: UsageInfo | None = None
    includes_reasoning: bool | None = None
    image_data: str = ""
    image_media_type: str = ""
    # Provider-normalized terminal reason on DONE events, e.g. "stop",
    # "tool_calls", "length", "max_tokens", or "max_output_tokens".
    finish_reason: str = ""
    # Responses can complete one response while explicitly requesting another
    # sampling step. This is a turn-control signal, not a transport finish reason.
    end_turn: bool | None = None
    # Provider-native metadata kept off the user-facing UI by default. Adapters
    # attach small raw fragments here so usage deltas, stop reasons, and future
    # provider-specific fields are not discarded by normalization.
    raw: dict[str, Any] = field(default_factory=dict)
    # Provider-declared text phase for TEXT_CHUNK events, e.g. "commentary" or
    # "final_answer" from the Responses API message item.
    phase: str = ""

    # Stable provider content identity. Codex carries item_id on every delta;
    # Pi carries contentIndex through start/delta/end.
    item_id: str = ""
    content_index: int | None = None
    content_kind: str = ""
    lifecycle: str = "delta"
    # Provider-native output items that must be round-tripped internally on the
    # next request, such as Responses encrypted reasoning. Kept out of raw UI
    # diagnostics so opaque provider state is not exposed in inspector payloads.
    provider_items: list[dict[str, Any]] = field(default_factory=list)
    # True only at a provider's semantic item-completion boundary, never when
    # a JSON prefix merely happens to parse. These calls may execute in flight.
    tool_calls_committed: bool = False
    # Opaque provider response identity, kept separate from public diagnostics.
    response_id: str = ""
    rate_limits: dict[str, Any] | None = None
    # Per-message telemetry from OutputItemDone, independent of turn usage.
    content_token_count: int | None = None


class _UnspecifiedMessageContent(str):
    """Distinguish an omitted scalar from an explicit conflicting empty edit."""


_UNSPECIFIED_MESSAGE_CONTENT = _UnspecifiedMessageContent("")


class _MessageContent:
    """Keep the legacy dataclass argument while projecting authoritative parts."""

    def __get__(self, message, owner=None):
        if message is None:
            return _UNSPECIFIED_MESSAGE_CONTENT
        parts = message.__dict__.get("annotated_content")
        if parts is not None:
            message._validate_annotated_content()
            return "".join(part.content["text"] for part in parts)
        return message.__dict__.get("_scalar_content", "")

    def __set__(self, message, value):
        parts = message.__dict__.get("annotated_content")
        if parts is not None:
            if value != self.__get__(message):
                raise ValueError("edit annotated_content together with its annotations")
            return
        message.__dict__["_scalar_content"] = value


@dataclass
class LLMMessage:
    """
    统一消息格式。

    对应 OpenAI Chat Completions 的 messages 数组元素，
    同时支持 tool_call 和 tool_result。
    """

    role: str  # system / user / assistant / tool
    content: str = cast(str, _MessageContent())
    name: str | None = None  # 用于 tool 角色

    # assistant 角色的工具调用
    tool_calls: list[ToolCallEvent] | None = None

    # tool 角色的结果
    tool_call_id: str | None = None

    # Anthropic is_error: True when this tool result is an error, so the adapter
    # marks the tool_result block with is_error (cc utils/messages.ts) instead of
    # the model inferring failure from the result text. Other providers ignore it.
    is_error: bool = False

    # Responses API assistant message phase, e.g. commentary/final_answer.
    # Other providers ignore this field.
    phase: str = ""

    # Local provenance survives history/checkpoint reconstruction without
    # changing the provider phase or its native replay items.
    answer_source: str = ""

    # Provider-native Responses output items to round-trip on the next request.
    # This preserves opaque encrypted reasoning/function_call items across the
    # stateless Responses transcript replay and is never rendered in the UI.
    provider_items: list[dict[str, Any]] = field(default_factory=list)
    # The native model body is projected and bounded on admission. Raw MCP
    # CallToolResult lives only in ToolResult / the private execution record.
    mcp_output: str | list[dict[str, Any]] | None = field(default=None, repr=False)
    tool_search_output: list[dict[str, Any]] | None = field(default=None, repr=False)
    # Source Code Mode uses an ordered, already bounded content-item body.
    # Display receipts never replace this provider-visible projection.
    code_mode_output: list[dict[str, Any]] | None = field(default=None, repr=False)
    history_notes_output: str | list[dict[str, Any]] | None = field(default=None, repr=False)
    private_model_only: bool = False
    input_origin: str = ""

    # user 角色的图片附件（多模态输入）
    # 每项: {"media_type": "image/png", "data": "<base64>"}
    images: list[dict[str, str]] = field(default_factory=list)

    # user role document attachments for provider-native multimodal inputs.
    # Each item: {"media_type": "application/pdf", "data": "<base64>", "file_name": "paper.pdf"}
    documents: list[dict[str, str]] = field(default_factory=list)

    # Durable, scoped references used to rehydrate media after a session resume.
    # Provider adapters ignore this field and only consume images/documents.
    attachment_refs: list[dict[str, Any]] = field(default_factory=list)

    # Trusted runtime reminder body attached by ContextBuilder. ``content`` is
    # still the provider projection; this field is the provenance signal used
    # when refreshing or removing injected context.
    runtime_context: str = ""

    # Set by user-turn admission, not inferred from the text or the user role.
    # Skills, hook feedback, generated media and summaries also use that role.
    # Provider adapters ignore this durable provenance field.
    is_user_input: bool = False
    # Host acceptance facts are independent of later provider wrapping and
    # queued delivery. Only model item ID/turn/content kinds project to Responses;
    # public message ID, acceptance order and body spans stay private.
    accepted_input: dict[str, Any] | None = field(default=None, repr=False)
    # Source verified skill invocations are runtime-only and turn-matched.
    invoked_user_owned_skill_paths: tuple[str, ...] = field(default=(), repr=False)

    # Pi's native transcript carries a message timestamp.  It is assigned once
    # when a message enters the durable MiniCode history and then replayed on
    # every provider request.  Re-generating it while rebuilding a request
    # changes the serialized transcript and defeats exact-prefix caching.
    # ``None`` keeps old callers/snapshots compatible; adapters use a stable
    # deterministic fallback for such legacy messages.
    timestamp_ms: int | None = None
    native_tool_output: str | list[dict[str, Any]] | None = field(default=None, repr=False)
    # Source ContextualUserFragment identity, independent of provider phase.
    content_kind: str = ""
    content_metadata: dict[str, Any] = field(default_factory=dict)
    # Client-authored orphan named tool output marker for compaction retention.
    client_authored: bool = False
    # Source AnnotatedContent owns every content/kind/provenance position. This
    # first integration accepts only developer/contextual-user InputText; native
    # output replay and admitted inputs keep their existing owners.
    annotated_content: tuple[AnnotatedContent, ...] | None = field(default=None, repr=False)
    # Message attribution (e.g. turn_id) is independent of per-part metadata.
    message_metadata: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.annotated_content is not None:
            object.__setattr__(self, "annotated_content", tuple(self.annotated_content))
            self._validate_annotated_content()
            raw = self.__dict__.get("_scalar_content", _UNSPECIFIED_MESSAGE_CONTENT)
            projected = "".join(part.content["text"] for part in self.annotated_content)
            if raw is not _UNSPECIFIED_MESSAGE_CONTENT and raw != projected:
                raise ValueError("content must be derived from annotated_content")
            # Parts retain the sole authoritative text. No duplicate scalar body.
            self.__dict__.pop("_scalar_content", None)
        elif self.__dict__.get("_scalar_content") is _UNSPECIFIED_MESSAGE_CONTENT:
            self.__dict__["_scalar_content"] = ""
        self.message_metadata = deepcopy(self.message_metadata)
        self.__dict__["_annotated_content_ready"] = True

    def __setattr__(self, name, value):
        if name == "annotated_content" and self.__dict__.get("_annotated_content_ready"):
            raise ValueError("replace annotated_content through with_annotated_content")
        object.__setattr__(self, name, value)

    def _validate_annotated_content(self) -> None:
        if not isinstance(self.message_metadata, dict) or {"content_item_kinds", "content_item_metadata"} & self.message_metadata.keys():
            raise ValueError("message_metadata cannot own positional content annotations")
        if self.annotated_content is None:
            return
        if self.role not in {"developer", "user"} or any(
            not isinstance(part, AnnotatedContent) or part.content.get("type") != "input_text"
            for part in self.annotated_content
        ):
            raise ValueError("annotated_content currently requires developer or contextual-user InputText")
        if (self.content_kind or self.content_metadata or self.provider_items or self.images or self.documents
            or self.attachment_refs or self.runtime_context or self.is_user_input or self.accepted_input is not None
            or self.tool_calls or self.tool_call_id or any(value is not None for value in (
                self.mcp_output, self.tool_search_output, self.code_mode_output, self.history_notes_output, self.native_tool_output))):
            raise ValueError("annotated_content cannot replace another body, native replay, or admitted input")

    def with_annotated_content(self, parts) -> LLMMessage:
        """Replace the single authoritative body without retaining stale text."""
        return replace(self, content=_UNSPECIFIED_MESSAGE_CONTENT, annotated_content=tuple(parts))

    def image_input_count(self) -> int:
        """Count ordinary pixels and provider-native typed tool image blocks."""
        typed_count = sum(
            sum(1 for item in output if isinstance(item, dict) and item.get("type") == "input_image")
            for output in (self.code_mode_output, self.mcp_output, self.history_notes_output, self.native_tool_output)
            if isinstance(output, list)
        )
        return len(self.images) + typed_count

    def has_image_inputs(self) -> bool:
        """Recognize ordinary pixels and provider-native tool image blocks."""
        return self.image_input_count() > 0

    def without_image_inputs(
        self,
        *,
        image_hints: list[str] | None = None,
        typed_placeholder: str = "image content omitted because you do not support image input",
    ) -> LLMMessage:
        """Project this request without changing canonical media or typed bodies."""
        if not self.has_image_inputs():
            return self
        updates: dict[str, Any] = {"images": []}
        if self.images and image_hints:
            updates["content"] = self.content + "\n\n" + "\n".join(image_hints)
        for name in ("code_mode_output", "mcp_output", "history_notes_output", "native_tool_output"):
            output = getattr(self, name)
            if isinstance(output, list) and any(
                isinstance(item, dict) and item.get("type") == "input_image" for item in output
            ):
                # Source context/unsupported_media.rs replaces each image in order.
                updates[name] = [
                    {"type": "input_text", "text": typed_placeholder}
                    if isinstance(item, dict) and item.get("type") == "input_image" else deepcopy(item)
                    for item in output
                ]
        return replace(self, **updates)

    def user_text_parts(self) -> list[str]:
        """Keep admitted runtime context and the user's text in separate wire blocks.

        Only the explicit provenance field can identify an app-owned prefix.
        Literal tags supplied by a user remain part of their original text.
        """
        if self.annotated_content is not None:
            self._validate_annotated_content()
            return [part.content["text"] for part in self.annotated_content]
        if self.input_origin == "agent" and self.provider_items:
            parts = [part for item in self.provider_items if item["type"] == "agent_message" for part in item["content"]]
            if any(part["type"] == "encrypted_content" for part in parts):
                raise ValueError("Encrypted agent messages require the Responses API")
            return [part["text"] for part in parts]
        text = self.content or ""
        if self.is_user_input and self.runtime_context:
            reminder = f"<system-reminder>\n{self.runtime_context}\n</system-reminder>"
            prefix = reminder + "\n\n"
            if text.startswith(prefix):
                user_text = text[len(prefix):]
                return [prefix, *([user_text] if user_text else [])]
        return [text] if text else []

    def to_openai_message(self) -> dict[str, Any]:
        """转换为 OpenAI Chat Completions API 格式。"""
        if self.provider_items:
            from backend.llm.native_compaction import require_native_context_origin
            require_native_context_origin([self])
        msg: dict[str, Any] = {"role": self.role}

        text_parts = self.user_text_parts() if self.role == "user" else []
        if self.role == "user" and (self.images or len(text_parts) > 1):
            parts: list[dict[str, Any]] = []
            parts.extend({"type": "text", "text": text} for text in text_parts)
            for img in self.images:
                media_type = img.get("media_type") or "image/png"
                data = img.get("data") or ""
                if not data:
                    continue
                parts.append(
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:{media_type};base64,{data}", **({"detail": img["detail"]} if img.get("detail") else {})},
                    }
                )
            if parts:
                msg["content"] = parts
        else:
            msg["content"] = "".join(text_parts) if self.role == "user" else self.content or ""

        if self.role == "tool" and self.mcp_output is not None:
            from backend.mcp.result_projection import mcp_text_output

            msg["content"] = mcp_text_output(self.mcp_output)
        if self.role == "tool" and self.code_mode_output is not None:
            msg["content"] = "\n".join(item["text"] for item in self.code_mode_output if item["type"] == "input_text")
        if self.role == "tool" and self.history_notes_output is not None:
            from backend.mcp.result_projection import mcp_text_output

            msg["content"] = mcp_text_output(self.history_notes_output)
        if self.role == "tool" and self.native_tool_output is not None:
            from backend.mcp.result_projection import mcp_text_output

            msg["content"] = mcp_text_output(self.native_tool_output)
        if self.role == "assistant" and self.tool_calls:
            msg["tool_calls"] = [
                {
                    "id": tc.id,
                    "type": "function",
                    "function": {
                        "name": tc.name,
                        "arguments": _safe_json_dumps(tc.arguments),
                    },
                }
                for tc in self.tool_calls
            ]
            # OpenAI 允许 tool_calls 存在时 content 为 null，但 DeepSeek 强要求必须为 string 否则报 400 Bad Request
            msg["content"] = self.content or ""

        # OpenAI-compatible reasoning gateways (DeepSeek, llama.cpp,
        # OpenCode-Go, etc.) require the provider's reasoning field to be
        # replayed on the assistant message that precedes a tool result.  Keep
        # the opaque value out of the normal UI content, but project the exact
        # field name captured by the adapter back onto the wire message.
        if self.role == "assistant" and self.provider_items:
            for item in self.provider_items:
                if not isinstance(item, dict):
                    continue
                item_type = str(item.get("type") or "").strip().lower()
                if item_type not in {"chat_reasoning", "reasoning_content"}:
                    continue
                field = str(
                    item.get("field")
                    or item.get("reasoning_field")
                    or "reasoning_content"
                ).strip()
                if field not in {"reasoning_content", "reasoning", "reasoning_text"}:
                    continue
                value = item.get("content")
                if value is None:
                    value = item.get("text")
                if isinstance(value, str):
                    msg[field] = value

        if self.role == "tool":
            msg["tool_call_id"] = self.tool_call_id or ""
            if self.name:
                msg["name"] = self.name

        return msg


_PI_CONTEXT_SAFETY_TOKENS = 4_096
NATIVE_ATTACHMENT_TOKEN_ESTIMATE = 2_000


def estimate_text_tokens(text: str) -> int:
    """Coarse UTF-8 estimate, shared by history, admission and request limits."""
    return (len(text.encode("utf-8")) + 3) // 4


def _responses_content_visible_bytes(content: str | list[dict[str, Any]]) -> int:
    from backend.mcp.result_projection import mcp_output_visible_bytes

    if isinstance(content, str):
        return len(content.encode("utf-8"))
    # PDF inputs retain the existing native-document estimate. Text, images,
    # audio and encrypted tool/agent bodies share the source output estimator.
    return mcp_output_visible_bytes([part for part in content if part["type"] != "input_file"]) + sum(
        NATIVE_ATTACHMENT_TOKEN_ESTIMATE * 4 for part in content if part["type"] == "input_file"
    )


def estimate_responses_item_tokens(item: dict[str, Any]) -> int:
    """Codex history.rs model-visible bytes, without transport framing."""
    kind = item.get("type")
    if kind == "message" or kind is None and "role" in item:
        size = _responses_content_visible_bytes(item["content"])
    elif kind == "agent_message":
        size = len((item["author"] + item["recipient"]).encode("utf-8")) + _responses_content_visible_bytes(item["content"])
    elif kind in {"reasoning", "compaction", "context_compaction"}:
        encrypted = item.get("encrypted_content")
        encoded_size = len(encrypted.encode("utf-8")) if encrypted is not None else 0
        # Reasoning and sampled-token compaction caches have distinct envelopes.
        size = max(0, encoded_size * 3 // 4 - 650) if kind == "reasoning" else (encoded_size + 2) // 3
    elif kind in {"function_call", "custom_tool_call"}:
        namespace = item.get("namespace")
        namespace = "functions" if namespace is None else namespace
        arguments = item["input" if kind == "custom_tool_call" else "arguments"]
        size = len((item["name"] + namespace + arguments).encode("utf-8"))
    elif kind in {"function_call_output", "custom_tool_call_output"}:
        identity = (item.get("call_id") or "") + (item.get("name") or "")
        if kind == "function_call_output":
            identity += item.get("namespace") or ""
        size = _responses_content_visible_bytes(item["output"]) + len(identity.encode("utf-8"))
    elif kind in {"additional_tools", "tool_search_output", "tool_search_call", "local_shell_call", "web_search_call"}:
        field = "tools" if kind in {"additional_tools", "tool_search_output"} else "arguments" if kind == "tool_search_call" else "action"
        value = item.get(field)
        size = 0 if value is None else len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    elif kind == "image_generation_call":
        size = len((item.get("revised_prompt") or "").encode("utf-8")) + (7373 if item.get("result") else 0)
    else:
        # Configuration updates, compaction triggers and ResponseItem::Other
        # have no model-visible replay content in the source history estimate.
        size = 0
    return (size + 3) // 4


def _estimate_responses_window_tokens(items: list[dict[str, Any]]) -> int:
    return sum(estimate_responses_item_tokens(item) for item in items)


def estimate_llm_message_tokens(message: LLMMessage, content: Any | None = None) -> int:
    if message.annotated_content is not None:
        projected = message.content
        if content is not None and content != projected:
            raise ValueError("token estimation cannot override annotated_content")
        return estimate_text_tokens(projected)
    windows = [item for item in message.provider_items if item.get("type") == NATIVE_COMPACTION_TYPE]
    if windows:
        # The adapter emits each returned window and skips its local carrier.
        return sum(_estimate_responses_window_tokens(window["output"]) for window in windows)
    if message.input_origin in ("agent", "supplied_history") and message.provider_items:
        return _estimate_responses_window_tokens(message.provider_items)
    if message.role == "tool":
        return estimate_responses_item_tokens(_responses_function_call_output_item(message))
    responses_types = {"reasoning", "function_call", "custom_tool_call", "tool_search_call", "tool_search_output", "message", "agent_message"}
    responses_items = [item for item in message.provider_items if item.get("type") in responses_types]
    native_tokens = _estimate_responses_window_tokens(responses_items)
    authoritative_text = message.role == "assistant" and any(item["type"] in {"message", "agent_message"} for item in responses_items)
    text = "" if authoritative_text else str(message.content if content is None else content)
    call_ids = {str(item.get("call_id") or item.get("id") or "") for item in responses_items
        if item["type"] in {"function_call", "custom_tool_call", "tool_search_call"}}
    for call in message.tool_calls or ():
        if call.id in call_ids:
            continue
        native_tokens += estimate_responses_item_tokens(_responses_function_call_input_item(call))
    ordinary_items = [item for item in message.provider_items if item.get("type") not in responses_types]
    if ordinary_items:
        text += _safe_json_dumps(ordinary_items)
    media_count = sum(bool(item.get("data")) for item in [*message.images, *message.documents])
    return estimate_text_tokens(text) + native_tokens + media_count * NATIVE_ATTACHMENT_TOKEN_ESTIMATE


def estimate_tool_schema_tokens(tools: list[dict[str, Any]] | None) -> int:
    return estimate_text_tokens(_safe_json_dumps(tools)) if tools else 0


def estimate_llm_context_tokens(
    messages: list[LLMMessage],
    tools: list[dict[str, Any]] | None = None,
) -> int:
    """Use the same item accounting as history retention and prompt admission."""
    return sum(estimate_llm_message_tokens(message) for message in messages) + estimate_tool_schema_tokens(tools)


def clamp_max_tokens_to_context(
    *,
    context_window: Any,
    messages: list[LLMMessage],
    tools: list[dict[str, Any]] | None,
    max_tokens: Any,
) -> int | float:
    """Apply Pi's request-time output clamp without rewriting model metadata."""

    if (
        isinstance(max_tokens, bool)
        or not isinstance(max_tokens, (int, float))
        or not math.isfinite(float(max_tokens))
    ):
        raise ValueError("maxTokens must be a finite number")
    requested: int | float = (
        int(max_tokens) if float(max_tokens).is_integer() else float(max_tokens)
    )
    requested = max(1, requested)
    if (
        isinstance(context_window, bool)
        or not isinstance(context_window, (int, float))
        or not math.isfinite(float(context_window))
        or context_window <= 0
    ):
        return requested
    available = (
        context_window
        - estimate_llm_context_tokens(messages, tools)
        - _PI_CONTEXT_SAFETY_TOKENS
    )
    return min(requested, max(1, available))


class LLMAdapter(ABC):
    """
    LLM 适配器抽象基类。

    所有 LLM Provider（OpenAI / Claude / 本地模型）都实现此接口。
    核心方法：stream_chat()，返回 StreamEvent 异步迭代器。
    """

    # Only runtime-factory adapters can be rebuilt with refreshed credentials.
    provider_adapter_spec: ProviderAdapterSpec | None = None

    def try_fallback_transport(self) -> bool:
        """Switch a replayable request to another supported transport, if any."""
        return False

    @property
    def supports_session_prewarm(self) -> bool:
        return False

    def schedule_session_preconnect(self, metadata: dict[str, Any]) -> asyncio.Task | None:
        return None

    def session_prewarm_needed(self, metadata) -> bool:
        return False

    def schedule_session_prewarm(self, messages, tools, metadata) -> asyncio.Task | None:
        return None

    async def close_thread_session(self, thread_id: str) -> None:
        return None

    async def transcribe_audio(self, content: bytes, *, filename: str, model: str, language: str = "", prompt: str = "") -> str:
        raise NotImplementedError("当前服务商不支持语音转文字，请选择兼容 audio/transcriptions 的服务。")

    @abstractmethod
    async def stream_chat(
        self,
        messages: list[LLMMessage],
        tools: list[dict[str, Any]] | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """
        流式调用 LLM。

        Args:
            messages: 对话消息列表
            tools: 工具 JSON Schema 列表（OpenAI function-calling 格式）
            metadata: provider request metadata for trace correlation. Adapters
                may ignore it when their provider or gateway does not support it.

        Yields:
            StreamEvent 事件流

        事件顺序：
        1. 多个 TEXT_CHUNK（文本片段）
        2. 零或多个 TOOL_CALL（工具调用）
        3. 一个 DONE（结束）
        """
        yield StreamEvent(type=StreamEventType.DONE)  # type: ignore[misc]

    @abstractmethod
    async def simple_chat(
        self,
        messages: list[LLMMessage],
        *,
        max_tokens: int | None = None,
    ) -> str:
        """
        非流式简单调用，用于摘要、压缩等内部任务。

        Returns:
            完整的回复文本。max_tokens 由有权威输出预算的辅助请求使用。
        """

    @staticmethod
    def annotate_side_call(
        context: LLMSideCallContext | None,
        *,
        provider: str,
        model_id: str,
    ) -> None:
        if context is None:
            return
        context.record["provider"] = str(provider or "")
        context.record["model"] = str(model_id or "")

    def model_id(self) -> str:
        """Return the adapter's main model without requiring provider casts."""
        settings = getattr(self, "_settings", None)
        return str(
            getattr(settings, "model", "") or getattr(self, "_model", "") or ""
        ).strip()

    def configured_tool_mode(self) -> str:
        settings = getattr(self, "_settings", None)
        spec = self.provider_adapter_spec
        return str(
            getattr(settings, "tool_mode", "")
            or getattr(spec, "tool_mode", "")
            or getattr(self, "_tool_mode", "")
            or ""
        )

    def estimate_tool_tokens(self, tools: list[dict[str, Any]] | None) -> int:
        return estimate_tool_schema_tokens(tools)

    def model_instructions(self) -> str:
        """Return instructions bound to this adapter's selected model."""
        settings = getattr(self, "_settings", None)
        return getattr(settings, "model_instructions", "") or getattr(self, "_model_instructions", "")

    def supported_reasoning_efforts(self) -> tuple[str, ...]:
        """Return reasoning levels exposed by this concrete transport."""

        capabilities = getattr(self, "capabilities", None)
        return tuple(
            str(value).strip().lower()
            for value in (getattr(capabilities, "reasoning_effort_levels", ()) or ())
            if str(value).strip()
        )

    def current_reasoning_effort(self) -> str:
        """Return the MiniCode canonical reasoning level for this adapter."""

        policy = getattr(self, "_reasoning_policy", None)
        if isinstance(policy, ReasoningPolicy):
            return policy.level
        capabilities = getattr(self, "capabilities", None)
        return (
            str(getattr(capabilities, "effective_reasoning_effort", "") or "")
            .strip()
            .lower()
        )

    def apply_reasoning_policy(self, policy: ReasoningPolicy) -> None:
        """Apply a canonical reasoning policy at the provider boundary."""

        self._reasoning_policy = policy

    def model_request_policy(self) -> ModelRequestPolicy:
        return getattr(self, "_model_request_policy", ModelRequestPolicy())

    def apply_model_request_policy(self, policy: ModelRequestPolicy, *, service_tier_provider: Callable[[], str | None] | None = None) -> None:
        """Bind model-owned settings to this adapter's real request boundary."""
        self._model_request_policy = policy
        self._root_service_tier_provider = service_tier_provider

    def root_service_tier_provider(self) -> Callable[[], str | None] | None:
        return getattr(self, "_root_service_tier_provider", None)

    def current_service_tier(self) -> str | None:
        provider = self.root_service_tier_provider()
        return provider() if provider is not None else self.model_request_policy().service_tier

    def configured_small_fast_model_id(self) -> str:
        """Return the optional configured model for auxiliary operations."""
        if self.provider_adapter_spec is not None:
            return self.provider_adapter_spec.small_fast_model.strip()
        settings = getattr(self, "_settings", None)
        return str(
            getattr(settings, "small_fast_model", "")
            or getattr(self, "_small_fast_model", "")
            or ""
        ).strip()

    def small_fast_model_id(self) -> str:
        """Require the configured small model when an operation requests it."""
        configured = self.configured_small_fast_model_id()
        if configured:
            return configured
        raise RuntimeError(
            "Small/fast model selection requires an explicit configured model"
        )

    def reset_prompt_cache_editing(self, *, conversation_id: str = "") -> None:
        """Reset provider-native cache-edit state after a local prefix rewrite.

        Most providers have no native cache-editing state. Adapters that do
        (currently Anthropic/Claude cache editing) override this hook so a
        time-based local microcompact cannot replay stale cache references.
        """

        del conversation_id

    async def side_query(
        self,
        messages: list[LLMMessage],
        *,
        options: "SideQueryOptions",
        turn_context: LLMTurnContext | None = None,
    ) -> str:
        """Run one observable auxiliary call without mutating main-loop state."""
        self.validate_context(messages)
        return await self._run_auxiliary_call(
            messages, options=options, turn_context=turn_context,
            complete=self._side_query_chat,
        )

    async def compact_context(
        self, messages: list[LLMMessage], *, turn_context: LLMTurnContext | None = None,
    ) -> LLMMessage:
        """Return a complete provider-native replacement window when supported."""
        raise NotImplementedError("This adapter does not support native compaction")

    @property
    def remote_compaction_v2(self) -> bool:
        return False

    @property
    def native_context_origin(self) -> str:
        """Provider endpoint whose encrypted continuation this adapter accepts."""
        return ""

    def validate_context(self, messages: list[LLMMessage]) -> None:
        self.validate_media_input(messages)
        from backend.llm.capabilities import capabilities_for_adapter
        from backend.llm.native_compaction import require_native_context_origin
        require_native_context_origin(
            messages, self.native_context_origin,
            allow_images=capabilities_for_adapter(self).vision is not False,
        )

    def validate_media_input(self, messages: list[LLMMessage]) -> None:
        from backend.llm.capabilities import capabilities_for_adapter
        if capabilities_for_adapter(self).vision is False and any(message.has_image_inputs() for message in messages):
            raise ValueError("The selected model declares text-only input and cannot receive image payloads.")

    async def _run_auxiliary_call(
        self,
        messages: list[LLMMessage],
        *,
        options: SideQueryOptions,
        turn_context: LLMTurnContext | None,
        complete: Callable[..., Awaitable[_SideResult]],
        switch_transport: Callable[[], bool] | None = None,
        on_retry: Callable[[Exception, int], Awaitable[None]] | None = None,
    ) -> _SideResult:
        """The shared retry, deadline and accounting owner for auxiliary I/O."""
        operation = str(options.operation or "side_query").strip() or "side_query"
        record: dict[str, Any] = {
            "id": f"side:{operation}:{uuid4().hex[:12]}",
            "operation": operation,
            "provider": "",
            "model": "",
            "status": "running",
            "elapsed_ms": 0,
            "usage": {
                "input_tokens": 0,
                "output_tokens": 0,
                "cache_creation_input_tokens": 0,
                "cache_read_input_tokens": 0,
                "reasoning_output_tokens": 0,
                "cost_usd": 0.0,
            },
        }
        call_context = LLMSideCallContext(
            options=options,
            record=record,
            turn=turn_context,
        )
        started = time.monotonic()
        attempt = 0
        transport_retries = 0
        adapter_request_retries = getattr(self, "_request_max_retries", None)
        max_retries = (
            max(0, int(options.max_retries))
            if options.max_retries is not None
            else (
                max(0, int(adapter_request_retries))
                if isinstance(adapter_request_retries, int) and not isinstance(adapter_request_retries, bool)
                else int(
                    _SIDE_QUERY_OPERATION_MAX_RETRIES.get(
                        operation, _SIDE_QUERY_MAX_RETRIES
                    )
                )
            )
        )
        try:
            while True:
                record["attempts"] = attempt + 1
                try:
                    attempt_timeout = (
                        options.attempt_timeout_seconds
                        if options.attempt_timeout_seconds is not None
                        else _SIDE_QUERY_ATTEMPT_TIMEOUT_SECONDS
                    )
                    result = await asyncio.wait_for(
                        complete(messages, context=call_context),
                        timeout=(attempt_timeout if attempt_timeout > 0 else None),
                    )
                    record["status"] = "completed"
                    record["retry_count"] = attempt
                    return result
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    classification = classify_llm_error(exc)
                    server_delay = retry_after_seconds(exc, default=None)
                    if (
                        not classification.retryable
                        or (classification.provider_error_type in {"busy", "policy_capacity_unavailable"}
                            and server_delay is None)
                    ):
                        raise
                    if transport_retries >= max_retries:
                        # responses_retry.rs resets the per-transport budget
                        # once. Keep all attempts on this one accounting owner.
                        if switch_transport is None or not switch_transport():
                            raise
                        switch_transport = None
                        transport_retries = 0
                        if server_delay is not None:
                            await asyncio.sleep(server_delay)
                        if on_retry is not None:
                            await on_retry(exc, 0)
                        attempt += 1
                        continue
                    delay_seconds = _SIDE_QUERY_BASE_DELAY_SECONDS * (2**transport_retries)
                    delay_seconds *= 0.9 + random.random() * 0.2
                    if server_delay is not None:
                        # Validated server advice owns the retry deadline; a
                        # local backoff cap must not shorten Retry-After.
                        delay_seconds = server_delay
                    attempt += 1
                    transport_retries += 1
                    if on_retry is not None:
                        await on_retry(exc, transport_retries)
                    logger.warning(
                        "Retrying auxiliary model call %s (%d/%d) in %.1fs after %s",
                        operation,
                        transport_retries,
                        max_retries,
                        delay_seconds,
                        classification.provider_error_type,
                    )
                    await asyncio.sleep(delay_seconds)
        except BaseException as exc:
            record["status"] = (
                "cancelled" if isinstance(exc, asyncio.CancelledError) else "failed"
            )
            record["error_type"] = type(exc).__name__
            record["retry_count"] = attempt
            raise
        finally:
            record["elapsed_ms"] = max(0, int((time.monotonic() - started) * 1000))
            if turn_context is not None:
                turn_context.side_call_records.append(record)

    async def _side_query_chat(
        self,
        messages: list[LLMMessage],
        *,
        context: LLMSideCallContext,
    ) -> str:
        """Provider override for explicit side-call policy and accounting."""

        if context.options.max_tokens is None:
            return await self.simple_chat(messages)
        return await self.simple_chat(
            messages,
            max_tokens=context.options.max_tokens,
        )

    @staticmethod
    def record_non_stream_usage(
        usage_obj: Any,
        *,
        provider: str,
        model_id: str | None,
        input_includes_cache_read: bool,
        input_includes_cache_write: bool = True,
        context: LLMSideCallContext | None = None,
        model_cost: Mapping[str, Any] | None = None,
        raw_usage: Mapping[str, Any] | None = None,
        completed: bool = True,
    ) -> None:
        """Price the auxiliary request before adding it to its owning turn."""
        from backend.agent.provider_protocol import add_usage
        from backend.llm.cost_tracker import CostTracker
        from backend.llm.openai_usage import (
            _first_usage_field, _get_cached_prompt_tokens,
            _get_cache_creation_prompt_tokens, _get_chat_prompt_tokens,
            _get_reasoning_output_tokens, _get_usage_cost_usd, _raw_usage_metadata,
        )

        usage = usage_obj if isinstance(usage_obj, UsageInfo) else UsageInfo(
            input_tokens=_get_chat_prompt_tokens(usage_obj),
            output_tokens=_first_usage_field(usage_obj, "output_tokens", "completion_tokens"),
            cache_creation_input_tokens=_get_cache_creation_prompt_tokens(usage_obj),
            cache_read_input_tokens=_get_cached_prompt_tokens(usage_obj),
            reasoning_output_tokens=_get_reasoning_output_tokens(usage_obj),
            input_includes_cache_read=input_includes_cache_read,
            input_includes_cache_write=input_includes_cache_write,
            cost_usd=_get_usage_cost_usd(usage_obj),
        )
        turn = context.turn if context is not None else None
        price_source = CostTracker.get_instance().record_usage_info(
            usage,
            model_id=str(model_id or ""),
            provider=provider,
            session_id=turn.cost_session_id if turn is not None else "",
            model_cost=model_cost,
            usage_reported=usage_obj is not None,
            completed=completed,
        )
        if context is not None:
            request_record = {
                "provider": provider,
                "model": str(model_id or ""),
                "usage": dict(vars(usage)),
                "raw_usage": dict(raw_usage) if raw_usage is not None else _raw_usage_metadata(usage_obj),
                "price_source": price_source,
            }
            previous_usage = context.record.get("usage")
            operation_usage = UsageInfo(**previous_usage) if previous_usage is not None else UsageInfo(cost_usd=0.0)
            add_usage(operation_usage, usage)
            context.record.setdefault("requests", []).append(request_record)
            context.record.update({**request_record, "usage": dict(vars(operation_usage))})
        if turn is not None:
            add_usage(turn.usage, usage)

    def supports_hosted_web_search(self) -> bool:
        """Whether this exact provider wire contract supports hosted search."""
        return False

    def hosted_web_search_supports_blocked_domains(self) -> bool:
        return False

    def hosted_web_search_supports_cached(self) -> bool:
        return False

    def hosted_web_search_supports_indexed(self) -> bool:
        return False


def _safe_json_dumps(obj: Any) -> str:
    """安全的 JSON 序列化。"""
    import json

    try:
        return json.dumps(obj, ensure_ascii=False)
    except (TypeError, ValueError):
        return str(obj)
