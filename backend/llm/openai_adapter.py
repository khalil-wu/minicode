"""
OpenAI 适配器（DESIGN.md §一 LLM Adapter）。

支持两种 wire API：
  - "responses": OpenAI Responses API（client.responses.create）
  - "chat":      OpenAI Chat Completions API（client.chat.completions.create）

根据 config.wire_api 自动选择。
兼容 OpenAI 及所有兼容 API（Lucen、vLLM、LiteLLM、OpenRouter 等）。
"""

from __future__ import annotations

from collections.abc import Mapping
from copy import deepcopy

import base64
import binascii
import asyncio
import json
import logging
import math
import mimetypes
import re
import time
from dataclasses import replace
from contextlib import aclosing, asynccontextmanager
from types import SimpleNamespace
from typing import Any, AsyncIterator
from urllib.parse import parse_qsl, urlencode, urljoin, urlparse, urlsplit, urlunsplit
from uuid import uuid4

import httpx
from backend.application_network import SourceHttpClient, SourceHttpOptions
from backend.network.native import SourceHttpStatusError, SourceTransportError
from backend.llm.command_auth import CommandBearerAuth
from websockets.exceptions import ConnectionClosed, InvalidStatus

from backend.config import LLMSettings
from backend.llm.responses_metadata import configured_turn_metadata, extension_turn_metadata
from backend.llm.responses_websocket import (
    ResponsesWebSocketPool, ResponsesWebSocketRequest, ResponsesWebSocketSession, WEBSOCKET_BETA,
    TURN_STATE_HEADER,
    responses_turn_state_from_headers,
)
from backend.llm.responses_input import (
    _responses_function_call_input_item,
    _responses_function_call_output_item,
    admitted_response_items,
    insert_missing_tool_output,
    message_response_item,
    normalize_compacted_tool_pairs,
    pop_content_token_count,
    prepare_content_item_kinds,
    prepare_third_party_response_items,
    strip_audio_when_unsupported,
)
from backend.llm.native_compaction import (
    NATIVE_COMPACTION_TYPE, native_compaction_windows,
    responses_context_origin, validate_compaction_window,
)
from backend.agent.lifecycle_errors import LifecycleStaleError
from backend.agent.stream_sanitizer import ThinkingStreamSanitizer
from backend.agent.prompting import (
    SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
    split_sys_prompt_prefix,
)
from backend.llm.errors import (
    LLMErrorType,
    ProviderErrorType,
    RESPONSES_CONTENT_FILTER_INCOMPLETE_CODE,
    classify_llm_error,
    retry_after_from_headers,
    retry_after_from_message,
    retry_after_seconds,
    llm_error_raw as _adapter_error_raw,
    _provider_error_body_details,
    _provider_response_body,
    _safe_provider_diagnostic_text,
)
from backend.llm.base import (
    capture_response_items,
    emit_provider_lifecycle_request,
    LLMAdapter,
    LLMSideCallContext,
    LLMTurnContext,
    LLMMessage,
    ProviderActivityEvent,
    SideQueryOptions,
    StreamEvent,
    StreamEventType,
    ToolCallDeltaEvent,
    ToolCallEvent,
    ToolCallStartEvent,
    UsageInfo,
    clamp_max_tokens_to_context,
    emit_provider_lifecycle_headers,
    emit_provider_lifecycle_response,
    estimate_tool_schema_tokens,
    sanitize_llm_request_metadata,
)
from backend.llm.capabilities import (
    ProviderCapabilities,
    capabilities_from_openai_settings,
    is_gpt_image_model,
)
from backend.llm.rate_limits import parse_all_rate_limits, parse_rate_limit_event
from backend.llm.openai_trace import (
    _CHAT_TOOL_FINISH_REASONS,
    _RESPONSES_MAX_OUTPUT_REASONS,
    _append_provider_timeline,
    _get_attr_or_item,
    _is_instruction_role,
    _json_fingerprint,
    _message_content_text,
    _provider_trace_safety,
    _response_finish_reason,
    _response_timeline_fields,
    _responses_reasoning_summary,
    _responses_safe_provider_value,
    _safe_request_summary,
    _safe_timeline_string,
    _short_sha256,
)

from backend.llm.openai_errors import (
    _clean_error_message,
    _error_status_code,
    _error_text,
)
from backend.llm.openai_payloads import (
    strict_schema_for_openai,
    _strip_openai_unsupported_fields,
)
from backend.llm.proxy_policy import (
    provider_proxy_url_for_base_url,
)
from backend.llm.openai_streaming import (
    _ToolCallAccumulator,
)
from backend.llm.sse import SSEMalformedBudget, iter_sse_data
from backend.llm.openai_usage import (
    usage_info_from_openai,
    _get_cached_prompt_tokens,
    _get_cache_creation_prompt_tokens,
    _get_chat_prompt_tokens,
    _get_reasoning_output_tokens,
    _get_usage_cost_usd,
    _get_usage_field,
    _raw_text_delta_metadata,
    _raw_usage_metadata,
)
from backend.tools.catalog import canonicalize_tool_schemas
from backend.secret_redaction import redact_secrets
from backend.llm.reasoning_effort import (
    normalize_reasoning_effort, reasoning_effort_levels, reasoning_effort_wire_map, reasoning_effort_wire_value,
)
from backend.llm.provider_contracts import ReasoningPolicy
from backend.permissions.network import (
    actual_peer_network_error,
    assess_network_url,
)

logger = logging.getLogger(__name__)
_RESPONSES_TRANSPORT_ACTIVITY = object()

_DELTA_DEBOUNCE_BYTES = 128

_OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH = 64


def _estimate_prompt_tokens_for_cache(text: str) -> int:
    """Approximate rendered prompt tokens using Codex's UTF-8 byte heuristic.

    Codex's ``approx_token_count`` divides UTF-8 byte length by four (rounded
    up), rather than counting Unicode code points.  That distinction matters
    for CJK text and emoji: a code-point estimate can incorrectly keep a
    prompt below OpenAI's 1,024-token explicit-breakpoint minimum.  This is
    only an eligibility estimate; the provider remains authoritative for the
    actual token count and cache behavior.
    """

    if not text:
        return 0
    byte_length = len(text.encode("utf-8"))
    return (byte_length + 3) // 4


def _reject_dedicated_image_agent_model(model: str) -> None:
    """Keep GPT Image models on the upstream Images API boundary.

    Codex calls the Images API for ``gpt-image-*`` models and Pi registers them
    in a separate ImagesProvider. OpenAI Responses image generation instead
    selects a mainline text model plus the built-in ``image_generation`` tool.
    Sending a GPT Image model through the text/agent Responses contract is
    therefore invalid and must fail before any provider request is made.
    """

    if is_gpt_image_model(model):
        raise RuntimeError(
            "provider_error_type=unsupported_capability: "
            f"{model} is a dedicated Images API model and cannot be selected "
            "as the text/agent model"
        )


# pi openai-completions.ts useMaxTokens: gateways that still require the
# legacy field; everything else (OpenAI, o-series, gpt-5) rejects plain
# max_tokens and needs max_completion_tokens.
_USE_LEGACY_MAX_TOKENS_BASEMARKS = (
    "chutes.ai",
    "api.deepseek.com",
    "api.moonshot.cn",
    "api.together.xyz",
    "api.nvidia.com",
    "api.lingbanpark.club",
    "api.z.ai",
)
_RESPONSES_MIN_MAX_OUTPUT_TOKENS = 16
_REMOTE_IMAGE_MAX_BYTES = 7_500_000
_REMOTE_IMAGE_MAX_REDIRECTS = 4


def _positive_token_limit(value: Any) -> int:
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(float(value))
        or value <= 0
    ):
        return 0
    return max(1, int(value))


def _resolved_responses_max_output_tokens(value: Any) -> int | None:
    """Resolve an explicit Responses cap while preserving Auto/Unset.

    MiniCode persists ``0`` as Auto. The Responses API treats omission as
    automatic provider/model selection, while positive legacy values below
    the protocol minimum must be lifted before any network request is made.
    """

    explicit = _positive_token_limit(value)
    if explicit <= 0:
        return None
    return max(_RESPONSES_MIN_MAX_OUTPUT_TOKENS, explicit)


def _clamped_responses_max_output_tokens(
    *,
    value: Any,
    context_window: Any,
    messages: list[LLMMessage],
    tools: list[dict[str, Any]] | None,
) -> int | None:
    explicit = _resolved_responses_max_output_tokens(value)
    if explicit is None:
        return None
    clamped = clamp_max_tokens_to_context(
        context_window=context_window,
        messages=messages,
        tools=tools,
        max_tokens=explicit,
    )
    # The context clamp is intentionally generic and may return one when the
    # estimated window is exhausted. Responses rejects values below sixteen,
    # so keep the wire payload protocol-valid and let the provider report an
    # actual context-window error if the estimate leaves less room than that.
    return max(_RESPONSES_MIN_MAX_OUTPUT_TOKENS, int(clamped))


def _chat_max_tokens_field(settings: LLMSettings, *, model: str | None = None) -> str:
    base_url = str(getattr(settings, "base_url", "") or "").lower()
    model_id = str(
        model if model is not None else getattr(settings, "model", "") or ""
    ).lower()
    if any(mark in base_url for mark in _USE_LEGACY_MAX_TOKENS_BASEMARKS):
        return "max_tokens"
    if model_id.startswith(("o1", "o3", "o4", "gpt-5")):
        return "max_completion_tokens"
    if str(getattr(settings, "provider", "") or "").strip().lower() == "custom":
        return "max_tokens"
    # pi's compat table only assigns the legacy field to known gateways; the
    # OpenAI API itself now rejects max_tokens on reasoning models.
    return "max_completion_tokens"


def _resolved_chat_max_tokens(
    settings: LLMSettings,
    *,
    model: str,
    requested_max_tokens: Any = None,
) -> int:
    """Resolve a safe explicit Chat output cap without borrowing side-model metadata."""

    explicit_request = _positive_token_limit(requested_max_tokens)
    if explicit_request:
        return explicit_request
    configured = _positive_token_limit(getattr(settings, "max_tokens", 0))
    if configured:
        return configured
    # ``0`` is MiniCode's Auto/Unset value.  Chat-compatible providers do not
    # share one portable default field or limit, so omission is the only safe
    # wire representation.  Positive explicit requests and verified provider
    # metadata above remain authoritative.
    return 0


def _prefetch_tool_call_event(tool_calls: list[ToolCallEvent]) -> StreamEvent | None:
    if not tool_calls:
        return None
    return StreamEvent(
        type=StreamEventType.TOOL_CALL,
        tool_calls=list(tool_calls),
        tool_calls_final=False,
    )


# Optional OpenAI chat fields MiniCode adds for tracing and prompt-cache
# affinity. They carry no answer content, so a gateway that rejects one can be
# served by dropping it rather than failing the turn.
_OPTIONAL_CHAT_FIELDS = ("metadata", "store", "prompt_cache_key", "stream_options")
_UNSUPPORTED_ARGUMENT_MARKERS = (
    "unrecognized request argument",
    "unknown parameter",
    "unsupported parameter",
    "unexpected keyword",
    "extra inputs are not permitted",
    "unknown field",
    "not supported",
)


def _without_unsupported_chat_fields(
    payload: dict[str, Any],
    unsupported: set[str],
) -> dict[str, Any]:
    if not unsupported:
        return dict(payload)
    return {key: value for key, value in payload.items() if key not in unsupported}


def _rejected_optional_chat_field(exc: Exception, payload: dict[str, Any]) -> str:
    """Return the optional field a gateway refused, or "" when unrelated."""

    if _error_status_code(exc) not in {400, 422}:
        return ""
    text = _error_text(exc)
    if not any(marker in text for marker in _UNSUPPORTED_ARGUMENT_MARKERS):
        return ""
    for field in _OPTIONAL_CHAT_FIELDS:
        if field in payload and field in text:
            return field
    return ""


_PROVIDER_ERROR_BODY_LOG_LIMIT = 1200
_PROVIDER_TIMELINE_LIMIT = 96


def _provider_host(base_url: str) -> str:
    parsed = urlparse(base_url or "https://api.openai.com/v1")
    return parsed.netloc or parsed.path.split("/")[0] or "unknown"


def _declared_reasoning_effort_levels_for_model(
    settings: LLMSettings,
    model: str | None = None,
) -> tuple[str, ...]:
    """Return capabilities only for the model they were resolved from.

    ``LLMSettings.reasoning_effort_levels`` describes ``settings.model``. Side
    calls may use ``small_fast_model`` instead; inheriting the primary model's
    levels would make an undeclared wire parameter look supported. Pi and Codex
    both attach reasoning capabilities to an individual model definition, so a
    different model remains unknown until its own metadata is available.
    """

    selected_model = str(settings.model or "").strip()
    wire_model = str(model or selected_model).strip()
    # An explicit capability list is also the compatibility contract for
    # direct/embedded adapter construction, where the caller intentionally
    # leaves ``settings.model`` empty. Codex attaches capabilities to a model
    # record when one is selected; it does not discard an explicitly supplied
    # record merely because a host has not named the model yet. A *different*
    # selected wire model remains unknown and must not inherit these levels.
    if selected_model and wire_model != selected_model:
        return ()
    return tuple(getattr(settings, "reasoning_effort_levels", ()) or ())


def _responses_reasoning_effort(
    settings: LLMSettings,
    *,
    model: str | None = None,
    effort: str | None = None,
    has_tools: bool = False,
) -> str:
    del has_tools
    wire_model = str(model or settings.model or "").strip()
    levels = _declared_reasoning_effort_levels_for_model(settings, wire_model)
    raw_effort = settings.reasoning_effort if effort is None else effort
    if str(raw_effort or "").strip().lower() == "off":
        resolved = reasoning_effort_levels(wire_model, settings.wire_api, levels)
        return "none" if "none" in resolved else ""
    selected = normalize_reasoning_effort(
        wire_model,
        settings.wire_api,
        raw_effort,
        levels,
        getattr(settings, "default_reasoning_effort", ""),
    )
    return reasoning_effort_wire_value(wire_model, selected)


def _chat_reasoning_effort(
    settings: LLMSettings,
    *,
    model: str | None = None,
    disable_reasoning: bool = False,
) -> str:
    """Return Pi's OpenAI-compatible Chat reasoning-effort parameter.

    Provider-specific thinking formats need an explicit compatibility record.
    The generic Chat adapter follows Pi's OpenAI-style fallback and emits
    ``reasoning_effort`` only when the selected model declares that capability.
    """
    wire_model = str(model or settings.model or "").strip()
    levels = _declared_reasoning_effort_levels_for_model(settings, wire_model)
    if not levels:
        return ""
    requested = str(settings.reasoning_effort or "").strip().lower()
    if disable_reasoning or requested == "off":
        return "none" if "none" in levels else ""
    if not requested:
        requested = (
            str(getattr(settings, "default_reasoning_effort", "") or "").strip().lower()
        )
    return reasoning_effort_wire_value(wire_model, requested, "chat") if requested in levels else ""


def _chat_thinking_control(
    settings: LLMSettings,
    *,
    model: str | None = None,
    disable_reasoning: bool = False,
) -> dict[str, str] | None:
    """Map GLM's documented Chat thinking switch for auxiliary calls."""
    wire_model = str(model or settings.model or "").strip().lower()
    requested = str(settings.reasoning_effort or "").strip().lower()
    if (
        re.match(r"^glm(?:[-_.]|$)", wire_model)
        and (disable_reasoning or requested in {"off", "none", "minimal"})
    ):
        return {"type": "disabled"}
    return None


def _prompt_cache_retention_request(settings: LLMSettings) -> str:
    retention = (
        str(getattr(settings, "prompt_cache_retention", "") or "").strip().lower()
    )
    return retention if retention in {"24h", "in_memory"} else ""


def _responses_reasoning_request(
    settings: LLMSettings,
    *,
    model: str | None = None,
    has_tools: bool = False,
) -> dict[str, Any]:
    """Request provider-visible reasoning summaries whenever the gateway allows it."""
    reasoning: dict[str, Any] = {}
    summary = _responses_reasoning_summary(settings, model=model)
    if summary:
        reasoning["summary"] = summary
    effort = _responses_reasoning_effort(
        settings,
        model=model,
        has_tools=has_tools,
    )
    if effort:
        reasoning["effort"] = effort
    return reasoning


def _responses_disabled_reasoning_request(
    settings: LLMSettings,
    *,
    model: str | None = None,
) -> dict[str, str]:
    """Disable reasoning only when the actual wire model declares ``none``."""

    effort = _responses_reasoning_effort(
        settings,
        model=model,
        effort="none",
    )
    return {"effort": effort} if effort else {}


def _responses_include_request(
    settings: LLMSettings,
    *,
    has_tools: bool = False,
    reasoning_request: dict[str, Any] | None = None,
) -> list[str]:
    """Match Codex and Pi's stateless Responses reasoning replay request.

    Codex requests encrypted reasoning on every Responses HTTP turn and Pi
    round-trips provider-native reasoning items with ``store: false``.
    MiniCode sends this optional field as part of the explicit Responses
    request contract; provider rejection is surfaced to the caller.
    """
    del settings, has_tools, reasoning_request
    return ["reasoning.encrypted_content"]


def _chat_tool_protocol_error(
    finish_reason: str,
    tool_calls: list[ToolCallEvent],
) -> str:
    reason = str(finish_reason or "").strip().lower()
    tool_reasons = _CHAT_TOOL_FINISH_REASONS
    if tool_calls and reason not in tool_reasons | _RESPONSES_MAX_OUTPUT_REASONS:
        return (
            "OpenAI Chat returned executable tool calls with an incompatible "
            f"finish_reason ({reason or 'missing'})."
        )
    if not tool_calls and reason in tool_reasons:
        return (
            f"OpenAI Chat ended with finish_reason={reason} but returned no "
            "complete tool calls."
        )
    return ""


def _chat_incomplete_tool_call_error(
    dropped: list[dict[str, Any]],
    *,
    tool_call_count: int,
    finish_reason: str,
    request_summary: dict[str, Any] | None,
) -> StreamEvent | None:
    """Refuse a Chat turn whose streamed tool batch lost a call.

    ``_chat_tool_protocol_error`` only notices a *fully* empty batch, so two
    parallel calls where one never received an id would execute half of what
    the model asked for. The Responses path already fails closed here
    (``terminal_function_call_missing``); keep Chat identical.

    Returns ``None`` when nothing executable was lost. A gateway that emits a
    stray malformed tool frame and then answers in text with
    ``finish_reason=stop`` produced no tool batch at all — that is a provider
    quirk to discard, not a partially-executed turn, and failing it would
    throw away a valid answer.
    """

    if not dropped:
        return None
    reason = str(finish_reason or "").strip().lower()
    if tool_call_count == 0 and reason not in _CHAT_TOOL_FINISH_REASONS:
        return None
    return StreamEvent(
        type=StreamEventType.ERROR,
        content=(
            f"OpenAI Chat streamed {len(dropped)} tool call(s) without an id or "
            "name; refusing to execute a partial tool batch."
        ),
        raw={
            "provider": "openai_chat_completions",
            "event_type": "incomplete_streamed_tool_call",
            "provider_error_type": "protocol",
            "error_type": "api",
            "protocol_error_code": "incomplete_streamed_tool_call",
            "finish_reason": finish_reason,
            "tool_call_count": tool_call_count,
            "dropped_tool_call_count": len(dropped),
            "dropped_tool_calls": dropped,
            "request_summary": request_summary or {},
            "safety": _provider_trace_safety(),
        },
    )


def _extract_url_citations(event: Any) -> list[dict[str, Any]]:
    """Extract url_citation annotations from a response.output_text.done event.

    The OpenAI Responses API attaches citation annotations to the completed
    output text. Each url_citation carries a URL, title, and optional
    start/end indices into the text. We normalize them into a flat list of
    dicts so the frontend can merge them with web-search sources.
    """
    annotations = getattr(event, "annotations", None)
    if not annotations:
        annotation = getattr(event, "annotation", None)
        annotations = [annotation] if annotation is not None else None
    if not annotations:
        return []
    citations: list[dict[str, Any]] = []
    for ann in annotations:
        ann_type = getattr(ann, "type", "")
        if ann_type != "url_citation":
            continue
        url = getattr(ann, "url", "") or ""
        title = getattr(ann, "title", "") or ""
        start = getattr(ann, "start_index", None)
        end = getattr(ann, "end_index", None)
        if not url:
            continue
        entry: dict[str, Any] = {"url": str(url), "title": str(title)}
        if start is not None and end is not None:
            entry["range"] = [int(start), int(end)]
        citations.append(entry)
    return citations


def _provider_error_fields(exc: Exception, body: str) -> tuple[str, str]:
    code = str(getattr(exc, "code", "") or "")
    error_type = str(getattr(exc, "type", "") or "")
    if code and error_type:
        return code, error_type
    try:
        payload = json.loads(body) if body else {}
    except (TypeError, ValueError):
        payload = {}
    if isinstance(payload, dict):
        error_obj = (
            payload.get("error") if isinstance(payload.get("error"), dict) else payload
        )
        if isinstance(error_obj, dict):
            code = code or str(error_obj.get("code") or "")
            error_type = error_type or str(error_obj.get("type") or "")
    return (
        _safe_provider_diagnostic_text(code, limit=160),
        _safe_provider_diagnostic_text(error_type, limit=160),
    )


def _truncate_provider_body(body: str) -> str:
    compact = _safe_provider_diagnostic_text(
        re.sub(r"\s+", " ", body or "").strip(),
        limit=_PROVIDER_ERROR_BODY_LOG_LIMIT + 1,
    )
    if len(compact) > _PROVIDER_ERROR_BODY_LOG_LIMIT:
        return compact[:_PROVIDER_ERROR_BODY_LOG_LIMIT] + "..."
    return compact


def _provider_error_hint(exc: Exception) -> str:
    classification = classify_llm_error(exc)
    status = _error_status_code(exc)
    body = _provider_response_body(exc)
    code, error_type = _provider_error_fields(exc, body)
    parts = []
    if classification.provider_error_type != "unknown":
        parts.append(f"provider_error_type={classification.provider_error_type}")
    if status is not None:
        parts.append(f"status={status}")
    if code:
        parts.append(f"provider_error_code={code}")
    if error_type:
        parts.append(f"provider_error_schema_type={error_type}")
    return " ".join(parts)


def _adapter_error_content(prefix: str, exc: Exception) -> str:
    hint = _provider_error_hint(exc)
    suffix = f" ({hint})" if hint else ""
    body_details = _provider_error_body_details(_provider_response_body(exc))
    message = str(body_details.get("message") or
        _safe_provider_diagnostic_text(_clean_error_message(exc), limit=240) or "provider request failed")
    return f"{prefix}: {message}{suffix}"


def _responses_sse_headers(headers: dict[str, Any]) -> dict[str, Any]:
    return {
        **{name: value for name, value in headers.items() if name.lower() != "accept"},
        "Accept": "text/event-stream",
    }


def _is_codex_backend_url(url: str) -> bool:
    parsed = urlsplit(str(url or ""))
    host = (parsed.hostname or "").strip().lower()
    if host not in {"chatgpt.com", "chat.openai.com"}:
        return False
    return "/backend-api/codex" in (parsed.path or "")


def _encode_zstd_json_payload(payload: dict[str, Any]) -> bytes | None:
    try:
        import zstandard
    except ImportError:
        return None
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return zstandard.ZstdCompressor(level=3).compress(raw)


@asynccontextmanager
async def _openai_http_stream(
    client: Any,
    method: str,
    url: str,
    *,
    headers: dict[str, Any],
    json_payload: dict[str, Any],
    compress_zstd: bool = False,
    request_auth: httpx.Auth | None = None,
) -> AsyncIterator[Any]:
    """Open a raw stream with an explicit response close boundary.

    ``httpx.AsyncClient.stream`` is implemented as an async-generator context
    manager. If an outer consumer returns immediately after a provider ``error``
    event, closing that nested generator during ``GeneratorExit`` can produce
    ``RuntimeError: generator didn't stop after athrow()``. The production
    client uses ``send(..., stream=True)`` so the response is closed directly;
    lightweight test doubles retain the older context-manager contract.
    """

    compressed_body = _encode_zstd_json_payload(json_payload) if compress_zstd else None
    request_headers = (
        {**headers, "Content-Encoding": "zstd", "Content-Type": "application/json"}
        if compressed_body is not None
        else headers
    )
    request_kwargs = (
        {"content": compressed_body}
        if compressed_body is not None
        else {"json": json_payload}
    )

    build_request = getattr(client, "build_request", None)
    send = getattr(client, "send", None)
    if callable(build_request) and callable(send):
        request = build_request(
            method,
            url,
            headers=request_headers,
            timeout=None,
            **request_kwargs,
        )
        try:
            response = await send(request, stream=True)
        except SourceHttpStatusError as error:
            # Source ResponsesHttpExecutor consumes typed401 before a stream
            # exists, then performs one ExternalRefresh for this request owner.
            # See NOTICE.source-command-auth-recovery; read/yield never replay.
            if (not isinstance(client, SourceHttpClient)
                    or not isinstance(request_auth, CommandBearerAuth)
                    or error.status_code != 401
                    or not await request_auth.recover_from_unauthorized(request)):
                raise
            response = await send(request, stream=True)
        try:
            yield response
        finally:
            close = getattr(response, "aclose", None)
            if callable(close):
                await close()
        return

    async with client.stream(
        method,
        url,
        headers=request_headers,
        timeout=None,
        **request_kwargs,
    ) as response:
        yield response


async def _close_async_iterator(iterator: Any) -> None:
    """Close an async iterator at every early-return provider boundary."""

    close = getattr(iterator, "aclose", None)
    if not callable(close):
        return
    try:
        await close()
    except (GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except Exception as exc:  # noqa: BLE001 - cleanup must not mask the root error
        logger.debug(
            "Provider async iterator close failed: %s",
            _clean_error_message(exc),
        )


def _instruction_text_from_responses_input(
    input_items: list[dict[str, Any]] | None,
) -> str:
    """Recover leading developer/system text for redacted request diagnostics.

    GPT-5.6 explicit caching moves stable instructions into developer
    ``input_text`` blocks because the Responses top-level ``instructions``
    field cannot carry a breakpoint. Diagnostics must still hash that logical
    instruction prefix without copying the prompt into the trace.
    """

    if not input_items:
        return ""
    parts: list[str] = []
    explicit_breakpoint_seen = False
    explicit_boundary_inserted = False
    for item in input_items:
        if not isinstance(item, dict) or not _is_instruction_role(item.get("role")):
            break
        content = item.get("content")
        if isinstance(content, str):
            text = content.strip()
        elif isinstance(content, list):
            text_parts = [
                str(block.get("text") or "").strip()
                for block in content
                if isinstance(block, dict) and isinstance(block.get("text"), str)
            ]
            text = "\n".join(text_parts).strip()
            if explicit_breakpoint_seen and parts and not explicit_boundary_inserted:
                parts.append(SYSTEM_PROMPT_DYNAMIC_BOUNDARY)
                explicit_boundary_inserted = True
        else:
            text = ""
        if text:
            parts.append(text)
        if isinstance(content, list) and any(
            isinstance(block, dict) and "prompt_cache_breakpoint" in block
            for block in content
        ):
            explicit_breakpoint_seen = True
    return "\n\n".join(parts)


def _openai_chat_messages(messages: list[LLMMessage]) -> list[dict[str, Any]]:
    """Keep admitted developer updates and split the leading instruction prefix."""
    chat_messages: list[dict[str, Any]] = []
    leading_instructions: list[str] = []
    seen_instruction_blocks: set[str] = set()
    accepting_leading_instructions = True
    tool_images: list[dict[str, Any]] = []

    for message in messages:
        role = str(message.role or "").strip().lower()
        if role != "tool" and tool_images:
            chat_messages.extend(tool_images)
            tool_images = []
        if _is_instruction_role(role):
            if not accepting_leading_instructions:
                if role == "developer":
                    chat_messages.append(message.to_openai_message())
                continue
            content = _message_content_text(message.content).strip()
            if not content or content in seen_instruction_blocks:
                continue
            seen_instruction_blocks.add(content)
            leading_instructions.append(content)
            continue

        accepting_leading_instructions = False
        if role == "tool" and message.content_kind == "code_mode.notify":
            # Defer notify messages until after every contiguous role="tool" result
            # so assistant(tool_calls) is always followed immediately by its tool outputs.
            call_label = f" ({message.tool_call_id})" if message.tool_call_id else ""
            tool_images.append({
                "role": "user",
                "content": f"[code_mode notify{call_label}]\n{message.content}",
            })
            continue
        chat_messages.append(message.to_openai_message())
        native_output = message.native_tool_output if message.native_tool_output is not None else message.code_mode_output
        if role == "tool" and native_output is not None and not isinstance(native_output, str):
            media_parts = []
            for item in native_output:
                if item["type"] == "input_image":
                    media_parts.append({"type": "image_url", "image_url": {
                        "url": item["image_url"], "detail": item["detail"]}})
                elif item["type"] == "input_audio":
                    from backend.llm.audio_preparation import (
                        UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER,
                        prepare_audio_url,
                    )

                    canonical_url, placeholder = prepare_audio_url(item.get("audio_url"))
                    if placeholder is not None or canonical_url is None:
                        media_parts.append({"type": "text", "text": placeholder or UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER})
                        continue
                    metadata, data = canonical_url.split(",", 1)
                    media_type = metadata[5:].split(";", 1)[0].lower()
                    audio_format = {"audio/wav": "wav", "audio/mpeg": "mp3"}.get(media_type)
                    if audio_format is None:
                        media_parts.append({"type": "text", "text": UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER})
                        continue
                    media_parts.append({"type": "input_audio", "input_audio": {"data": data, "format": audio_format}})
            if media_parts:
                tool_images.append({"role": "user", "content": media_parts})
            continue
        if role == "tool":
            from backend.mcp.result_projection import mcp_output_images

            native_images = mcp_output_images(message.mcp_output) if message.mcp_output is not None else message.images
        else:
            native_images = []
        if native_images:
            # Chat tool messages accept text only. Keep every tool response
            # together, then supply its pixels as native user image content.
            tool_images.append(LLMMessage(
                role="user", content=f"Image returned by {message.name or 'tool'} ({message.tool_call_id or ''}).",
                images=native_images,
            ).to_openai_message())

    chat_messages.extend(tool_images)

    if leading_instructions:
        chat_messages.insert(
            0, {"role": "system", "content": "\n\n".join(leading_instructions)}
        )
    return chat_messages


def _instruction_text_from_chat_payload(messages: list[dict[str, Any]] | None) -> str:
    if not messages:
        return ""
    parts: list[str] = []
    explicit_breakpoint_seen = False
    explicit_boundary_inserted = False
    for message in messages:
        if not isinstance(message, dict) or not _is_instruction_role(
            message.get("role")
        ):
            break
        content = message.get("content")
        text = _message_content_text(content).strip()
        if not text:
            continue
        has_explicit_breakpoint = isinstance(content, list) and any(
            isinstance(block, dict) and "prompt_cache_breakpoint" in block
            for block in content
        )
        if explicit_breakpoint_seen and parts and not explicit_boundary_inserted:
            parts.append(SYSTEM_PROMPT_DYNAMIC_BOUNDARY)
            explicit_boundary_inserted = True
        parts.append(text)
        if has_explicit_breakpoint:
            explicit_breakpoint_seen = True
    return "\n\n".join(parts)


def _chat_payload_input_items(
    messages: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    if not messages:
        return []
    prefix_length = 0
    for message in messages:
        if not _is_instruction_role(message.get("role")):
            break
        prefix_length += 1
    return messages[prefix_length:]


def _split_responses_instructions(
    messages: list[LLMMessage],
) -> tuple[str, list[LLMMessage]]:
    """Extract the current base while retaining ordered developer fragments."""
    instructions: list[str] = []
    input_messages: list[LLMMessage] = []
    accepting_leading_instructions = True
    for message in messages:
        role = str(message.role or "").strip().lower()
        if role == "system":
            content = _message_content_text(message.content)
            if accepting_leading_instructions and content:
                instructions.append(content)
            continue
        accepting_leading_instructions = False
        input_messages.append(message)
    return "\n\n".join(instructions), input_messages


def _responses_prompt_cache_key(client_metadata: dict[str, str] | None) -> str:
    """Use the canonical Responses session id as the prompt-cache key.

    Codex sends its session id directly, while Pi clamps that identity to the
    OpenAI maximum of 64 Unicode characters. Provider/model/prompt hashes are
    deliberately excluded because they would create a MiniCode-only contract.
    """

    session_id = str((client_metadata or {}).get("session_id") or "").strip()
    return session_id[:_OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH]


def _responses_identity_headers(
    client_metadata: dict[str, str] | None,
) -> dict[str, str]:
    """Project Responses identity onto MiniCode's HTTP headers.

    ``session-id``/``thread-id``/``x-client-request-id`` are OpenAI-generic
    identity/caching headers. The ``x-minicode-*`` entries carry MiniCode's
    own diagnostics; values are only sent when the host supplied them.
    """

    metadata = client_metadata or {}
    session_id = _valid_http_header_value(metadata.get("session_id"))
    thread_id = _valid_http_header_value(metadata.get("thread_id"))
    headers: dict[str, str] = {}
    if thread_id:
        headers["x-client-request-id"] = thread_id
    if session_id:
        headers["session-id"] = session_id
    if thread_id:
        headers["thread-id"] = thread_id
    if "x-codex-turn-metadata" in metadata:
        turn_metadata = metadata["x-codex-turn-metadata"]
        try:
            canonical = json.loads(turn_metadata)
        except (TypeError, ValueError):
            canonical = None
        if isinstance(canonical, dict):
            canonical.pop("tool_namespaces_info", None)
            turn_metadata = json.dumps(canonical, ensure_ascii=True, separators=(",", ":"))
        headers["x-codex-turn-metadata"] = turn_metadata
    for header_name in (
        "x-minicode-window-id",
        "x-minicode-turn-metadata",
        "x-minicode-parent-thread-id",
        "x-minicode-installation-id",
        "x-openai-subagent",
        "x-codex-parent-thread-id",
        "x-codex-window-id",
    ):
        value = _valid_http_header_value(metadata.get(header_name))
        if value is not None:
            headers[header_name] = value
    traceparent = _valid_http_header_value(metadata.get("ws_request_header_traceparent"))
    if traceparent is not None:
        headers["traceparent"] = traceparent
    tracestate = _valid_http_header_value(metadata.get("ws_request_header_tracestate"))
    if tracestate is not None:
        headers["tracestate"] = tracestate
    return headers


def _valid_http_header_value(value: Any) -> str | None:
    candidate = str(value or "").strip()
    if not candidate or any(ord(char) < 32 or ord(char) == 127 for char in candidate):
        return None
    return candidate[:512]


def _responses_side_client_metadata(
    options: SideQueryOptions | None,
    *, include_internal: bool = False,
) -> dict[str, str]:
    """Project Pi's standalone auxiliary-session identity."""

    if options is None:
        return {}
    session_id = str(options.session_id or "").strip()
    if not session_id:
        return {}
    thread_id = str(getattr(options, "thread_id", "") or "").strip() or session_id
    turn_id = str(getattr(options, "turn_id", "") or "").strip()
    metadata = {"session_id": session_id, "thread_id": thread_id}
    if turn_id:
        metadata["turn_id"] = turn_id
    if options.source_responses_metadata is not None:
        metadata = _responses_client_metadata({**metadata,
            "_source_responses_metadata": options.source_responses_metadata}, include_internal=include_internal)
        if options.source_window_id is not None:
            metadata["x-codex-window-id"] = options.source_window_id
        if options.source_subagent_header is not None:
            metadata["x-openai-subagent"] = options.source_subagent_header
    return metadata


def _responses_include_internal_metadata(settings: LLMSettings, destination: str) -> bool:
    # ModelProvider::include_internal_metadata: the built-in OpenAI provider
    # has its runtime flag set by create_openai_provider, even with a base override.
    if settings.include_internal_metadata or settings.provider == "openai":
        return True
    try:
        url = urlsplit(destination)
        host = url.hostname or ""
    except ValueError:
        return False
    return url.scheme == "https" and (host in {
        "api.openai.com", "chatgpt.com", "chat.openai.com", "chatgpt-staging.com",
    } or host.endswith((".chatgpt.com", ".chatgpt-staging.com")))


def _responses_client_metadata(
    request_metadata: dict[str, Any] | None,
    *, include_internal: bool = False,
    configured: tuple[tuple[str, str], ...] = (),
) -> dict[str, str]:
    """Project MiniCode turn identity into Codex Responses client metadata.

    Codex transports request identity in ``client_metadata`` rather than the
    public Responses ``metadata`` field. Keep MiniCode's richer local metadata
    local, and forward only the session/thread/turn lineage that Codex itself
    puts at the top level. Explicit Codex compatibility keys are preserved
    when a host supplies them.
    """

    metadata = request_metadata or {}

    def first(*keys: str) -> str:
        for key in keys:
            value = str(metadata.get(key) or "").strip()
            if value:
                return value
        return ""

    conversation_id = first("conversation_id")
    agent_mode = first("agent_mode").lower()
    agent_role = first("agent_role").lower()
    is_non_root_agent = (
        agent_mode in {"subagent", "background"}
        or agent_role in {"subagent", "background"}
        or agent_role.startswith("subagent:")
        or bool(first("x-openai-subagent", "subagent_kind"))
    )
    session_id = (
        first("session_id")
        or conversation_id
        or first(
            "minicode_app_session_id",
            "minicode_session_id",
        )
    )
    thread_id = first("thread_id")
    if not thread_id:
        thread_id = (
            first("minicode_task_id", "run_id")
            if is_non_root_agent
            else conversation_id
        )
    thread_id = thread_id or session_id
    turn_id = first(
        "turn_id",
        "assistant_message_id",
        "run_id",
    )

    client_metadata: dict[str, str] = {}
    if session_id:
        client_metadata["session_id"] = session_id
    if thread_id:
        client_metadata["thread_id"] = thread_id
    if turn_id:
        client_metadata["turn_id"] = turn_id

    passthrough = {
        "x-minicode-installation-id": (
            "minicode_installation_id",
            "installation_id",
        ),
        "x-minicode-window-id": (
            "x-minicode-window-id",
            "minicode_window_id",
            "window_id",
        ),
        "x-minicode-parent-thread-id": ("parent_thread_id",),
        "x-minicode-turn-metadata": ("x-minicode-turn-metadata",),
        "x-openai-subagent": ("x-openai-subagent", "subagent_kind"),
        "ws_request_header_traceparent": (
            "ws_request_header_traceparent",
            "traceparent",
        ),
        "ws_request_header_tracestate": (
            "ws_request_header_tracestate",
            "tracestate",
        ),
    }
    for target, sources in passthrough.items():
        value = first(*sources)
        if value:
            client_metadata[target] = value
    if is_non_root_agent and "x-openai-subagent" not in client_metadata:
        client_metadata["x-openai-subagent"] = "collab_spawn"
    source_metadata = metadata.get("_source_responses_metadata")
    if source_metadata is not None:
        # responses_metadata.rs::client_metadata has a fixed compatibility
        # projection. Dispatch facts and product extras live in the canonical
        # turn blob, rather than becoming arbitrary top-level wire keys.
        source = dict(source_metadata)
        if not source.get("workspaces"):
            source.pop("workspaces", None)
        kind = source.get("request_kind")
        if configured and kind in ("turn", "prewarm", "compaction"):
            extra = configured_turn_metadata(configured)
            # ExecutionMetadata::apply_to runs after the config overlay for
            # sampling and prewarm. Compaction has no executing model step.
            if kind != "compaction":
                extra.pop("model", None)
                extra.pop("reasoning_effort", None)
            source.update(extra)
        client_metadata = {key: client_metadata[key] for key in (
            "session_id", "thread_id", "turn_id", "x-openai-subagent",
        ) if key in client_metadata}
        for key, target in (
            ("installation_id", "x-codex-installation-id"),
            ("session_id", "session_id"), ("thread_id", "thread_id"), ("turn_id", "turn_id"),
            ("window_id", "x-codex-window-id"),
            ("parent_thread_id", "x-codex-parent-thread-id"),
            ("parent_turn_id", "parent_turn_id"), ("root_turn_id", "root_turn_id"),
        ):
            if source.get(key) is not None:
                client_metadata[target] = str(source[key])
        attribution = source.pop("mcp_attribution", None)
        if source.get("request_kind") is not None:
            client_metadata["x-codex-turn-metadata"] = json.dumps(source, ensure_ascii=True, separators=(",", ":"))
        if include_internal and attribution is not None:
            try:
                serialized = json.dumps(attribution, ensure_ascii=False, separators=(",", ":"))
                encoded_bytes = len(serialized.encode("utf-8"))
            except (TypeError, ValueError, OverflowError, RecursionError, UnicodeError):
                serialized = '{"status":"attribution_error","error_reason":"serialization_failed"}'
            else:
                if encoded_bytes > 16 * 1024:
                    serialized = '{"status":"attribution_error","error_reason":"payload_too_large"}'
            client_metadata["mcp_attribution"] = serialized
    return client_metadata


def _responses_detach_provider_json(
    value: Any, *, _seen: set[int] | None = None
) -> Any:
    """Detach authoritative Responses continuation data without rewriting it.

    Provider continuation is replay input, not a diagnostic projection.  In
    particular, encrypted reasoning and its summaries must survive capture,
    persistence, and replay byte-for-byte.  Reject non-JSON/cyclic SDK values
    instead of publishing a silently truncated continuation.
    """

    if value is None or isinstance(value, (bool, int, float, str)):
        return value

    seen = _seen if _seen is not None else set()
    value_id = id(value)
    if value_id in seen:
        raise TypeError("cyclic provider continuation value")
    seen.add(value_id)
    try:
        if isinstance(value, (list, tuple)):
            return [
                _responses_detach_provider_json(child, _seen=seen) for child in value
            ]
        if isinstance(value, dict):
            detached: dict[str, Any] = {}
            for key, child in value.items():
                if not isinstance(key, str):
                    raise TypeError("provider continuation object key is not a string")
                detached[key] = _responses_detach_provider_json(child, _seen=seen)
            return detached

        model_dump = getattr(value, "model_dump", None)
        if callable(model_dump):
            try:
                dumped = model_dump(mode="json", exclude_none=False)
            except TypeError:
                dumped = model_dump()
            return _responses_detach_provider_json(dumped, _seen=seen)

        raw_dict = getattr(value, "__dict__", None)
        if isinstance(raw_dict, dict):
            return _responses_detach_provider_json(raw_dict, _seen=seen)
    finally:
        seen.remove(value_id)

    raise TypeError(f"unsupported provider continuation value: {type(value).__name__}")


def _responses_error_details(
    error: Any,
    *,
    fallback: str,
) -> tuple[str, dict[str, Any]]:
    """Normalize provider Responses error objects into visible diagnostics."""

    safe_value = _responses_safe_provider_value(error)
    envelope = safe_value if isinstance(safe_value, dict) else {}
    mapping = envelope
    nested_error = envelope.get("error")
    if isinstance(nested_error, dict):
        mapping = nested_error

    details: dict[str, Any] = {}
    for key in (
        "message",
        "code",
        "type",
        "param",
        "status",
        "status_code",
        "request_id",
    ):
        value = mapping.get(key)
        if value is None and key in {"status", "status_code"}:
            # A wrapped websocket error keeps the HTTP status in the outer
            # envelope; recovery classification needs it.
            value = envelope.get(key)
        if value is None or isinstance(value, (dict, list)):
            continue
        if key == "message":
            value = _safe_provider_diagnostic_text(value)
        elif isinstance(value, str):
            value = _safe_provider_diagnostic_text(value, limit=160)
        details[key] = value

    for layer in (mapping, nested_error, envelope):
        if not isinstance(layer, dict):
            continue
        headers = layer.get("headers")
        if not isinstance(headers, dict):
            continue
        header_delay = retry_after_from_headers(headers, default=None)
        if header_delay is None:
            continue
        details["retry_after_seconds"] = header_delay
        details["retry_after_source"] = "header"
        break

    message = str(details.get("message") or "").strip()
    if not message and isinstance(error, str):
        message = _safe_provider_diagnostic_text(error)
    if not message and isinstance(error, (int, float, bool)):
        message = str(error)
    if not message:
        message = fallback
    details["message"] = message
    if "retry_after_seconds" not in details:
        code_norm = str(details.get("code") or "").strip().lower()
        if code_norm in {"rate_limit_exceeded", "slow_down"}:
            stated = retry_after_from_message(message, default=None)
            if stated is not None:
                details["retry_after_seconds"] = stated
                details["retry_after_source"] = "rate_limit_message"
    return message, details


_RESPONSES_TERMINAL_FAILURE_CODES = frozenset({
    "context_length_exceeded", "insufficient_quota", "credit_balance_exhausted",
    "organization_spend_limit_exceeded", "project_spend_limit_exceeded", "usage_not_included",
    "budget_reached", "flex_unavailable",
    "cyber_policy", "bio_policy", "misalignment_policy_violation", "content_policy_violation",
    "inference_hook_denied", "invalid_prompt",
    "invalid_access_program", "unsupported_access_program", "access_program_not_enabled",
    "model_not_found",
    "audio_too_large", "audio_too_short", "invalid_audio", "invalid_audio_data",
    "invalid_audio_format", "missing_audio_sample_rate",
})


def _responses_error_event_raw(
    event_type: str,
    error: Any,
    *,
    fallback: str,
    provider: str = "openai_responses",
) -> tuple[str, dict[str, Any]]:
    message, details = _responses_error_details(error, fallback=fallback)
    provider_error_code = str(details.get("code") or "").strip()
    code_norm = provider_error_code.lower()
    provider_error_schema_type = str(details.get("type") or "").strip()
    status_value = details.get("status_code")
    if status_value is None:
        status_value = details.get("status")
    parsed_status: int | None = None
    try:
        if status_value is not None and not isinstance(status_value, bool):
            parsed_status = int(status_value)
    except (TypeError, ValueError):
        parsed_status = None

    # Codex `responses_error.rs` classifies `response.failed` strictly by its
    # structured error code rather than letting prose ("Rate limit reached.
    # Please try again in 1s.") change type or fabricate server retry delays.
    structured_override: tuple[ProviderErrorType, LLMErrorType, bool] | None = None
    if code_norm == "policy_capacity_unavailable":
        structured_override = (ProviderErrorType.POLICY_CAPACITY_UNAVAILABLE, LLMErrorType.API, False)
    elif code_norm == "server_is_overloaded":
        structured_override = (ProviderErrorType.BUSY, LLMErrorType.API, False)
    elif code_norm in {"rate_limit_exceeded", "slow_down"}:
        structured_override = (ProviderErrorType.RATE_LIMIT, LLMErrorType.API, False)
    elif code_norm == "flex_unavailable":
        structured_override = (ProviderErrorType.FLEX_UNAVAILABLE, LLMErrorType.API, True)
    elif code_norm == "context_length_exceeded":
        structured_override = (ProviderErrorType.PROMPT_TOO_LONG, LLMErrorType.PROMPT_TOO_LONG, True)
    elif code_norm in {
        "insufficient_quota",
        "credit_balance_exhausted",
        "organization_spend_limit_exceeded",
        "project_spend_limit_exceeded",
        "usage_not_included",
        "budget_reached",
        "usage_limit_reached",
        "billing_error",
    }:
        structured_override = (ProviderErrorType.BILLING, LLMErrorType.BILLING, True)
    elif code_norm in {
        "invalid_api_key",
        "authentication_error",
        "unauthorized",
        "auth_error",
    }:
        structured_override = (ProviderErrorType.AUTH, LLMErrorType.AUTH, True)
    elif code_norm in {
        "convert_request_failed",
        "tool_schema_invalid",
    }:
        structured_override = (ProviderErrorType.PROTOCOL, LLMErrorType.PROVIDER_PROTOCOL, True)
    elif code_norm in {
        "cyber_policy",
        "bio_policy",
        "misalignment_policy_violation",
        "content_policy_violation",
        "inference_hook_denied",
        "access_program_not_enabled",
    }:
        structured_override = (ProviderErrorType.BLOCKED, LLMErrorType.BLOCKED, True)
    elif code_norm in {
        "invalid_prompt",
        "invalid_access_program",
        "unsupported_access_program",
        "audio_too_large",
        "audio_too_short",
        "invalid_audio",
        "invalid_audio_data",
        "invalid_audio_format",
        "missing_audio_sample_rate",
    }:
        structured_override = (ProviderErrorType.BLOCKED, LLMErrorType.API, True)
    elif code_norm in {"model_not_found", "invalid_model"}:
        structured_override = (ProviderErrorType.MODEL, LLMErrorType.MODEL, True)
    elif code_norm in {"content_filter", "safety_filter"}:
        structured_override = (ProviderErrorType.CONTENT_FILTER, LLMErrorType.BLOCKED, True)
    elif code_norm in {
        "server_error",
        "internal_error",
        "service_unavailable",
        "websocket_connection_limit_reached",
    }:
        structured_override = (ProviderErrorType.NETWORK, LLMErrorType.API, False)

    is_terminal_override = False
    if structured_override is not None:
        provider_error_type, error_type, is_terminal_override = structured_override
    elif event_type == "response.failed" and code_norm and parsed_status not in {401, 402, 403, 407}:
        # Unknown structured codes on response.failed remain retryable stream
        # errors (Codex ApiError::Retryable); prose inside `message` must not
        # reclassify them into rate_limit or busy. Still honor fatal schema
        # types or codes recognized without relying on free-form prose.
        structural_parts = [code_norm, provider_error_schema_type]
        if parsed_status is not None:
            structural_parts.append(f"status={parsed_status}")
        structural_classification = classify_llm_error(" ".join(p for p in structural_parts if p))
        if structural_classification.fatal:
            provider_error_type = structural_classification.provider_error_type
            error_type = structural_classification.error_type
            is_terminal_override = True
        else:
            provider_error_type = ProviderErrorType.NETWORK
            error_type = LLMErrorType.API
    else:
        classification_parts = [
            str(details.get(key) or "") for key in ("message", "code", "type")
        ]
        if parsed_status is not None:
            classification_parts.append(f"status={parsed_status}")
        classification_input = " ".join(classification_parts)
        classification = classify_llm_error(classification_input)
        provider_error_type = classification.provider_error_type
        error_type = classification.error_type
        if (
            event_type == "response.failed"
            and not classification.fatal
            and provider_error_type is ProviderErrorType.UNKNOWN
            and code_norm not in _RESPONSES_TERMINAL_FAILURE_CODES
        ):
            # A failed response with an unrecognized or missing code is a stream
            # failure the provider may not repeat; retry it with backoff rather
            # than ending the turn.
            provider_error_type = ProviderErrorType.NETWORK

    raw: dict[str, Any] = {
        "provider": provider,
        "event_type": event_type,
        "provider_error_type": provider_error_type,
        "error_type": error_type,
    }
    if parsed_status is not None:
        raw["status_code"] = parsed_status
    if provider_error_code:
        raw["provider_error_code"] = provider_error_code
    if provider_error_schema_type:
        raw["provider_error_schema_type"] = provider_error_schema_type
    if message:
        raw["provider_error_message"] = message
    stated_delay = None if is_terminal_override else details.get("retry_after_seconds")
    if stated_delay is not None:
        raw["retry_after_seconds"] = stated_delay
        retry_source = str(details.get("retry_after_source") or "").strip()
        if retry_source:
            raw["retry_after_source"] = retry_source
    raw["provider_error"] = details
    return message, raw


class ResponsesStreamError(RuntimeError):
    """A failed Responses event with its provider-owned diagnostic fields."""

    def __init__(self, event_type: str, error: Any, *, fallback: str, headers: Any = None):
        message, self.raw = _responses_error_event_raw(event_type, error, fallback=fallback)
        self.body = dict(self.raw["provider_error"])
        original_message = _get_attr_or_item(error, "message", None) or (error if isinstance(error, str) else message)
        # The shared projection keeps a compact summary; the exception retains
        # the complete redacted diagnostic for an expandable tool failure.
        diagnostic = _safe_provider_diagnostic_text(original_message, limit=len(str(original_message)))
        self.body["message"] = diagnostic
        self.raw["provider_error"] = self.body
        self.status_code = self.raw.get("status_code")
        self.retry_after_seconds = self.raw.get("retry_after_seconds")
        self.retry_after_source = self.raw.get("retry_after_source")
        from backend.llm.response_debug_context import (
            ResponseDebugContext,
            extract_response_debug_context_from_headers,
        )

        header_debug = extract_response_debug_context_from_headers(headers)
        body_request_id = str(self.body.get("request_id") or "").strip() or None
        self.request_id = header_debug.request_id or body_request_id
        self.response_debug_context = ResponseDebugContext(
            request_id=self.request_id,
            cf_ray=header_debug.cf_ray,
            auth_error=header_debug.auth_error,
            auth_error_code=header_debug.auth_error_code,
        )
        if not self.response_debug_context.is_empty():
            debug_dict = self.response_debug_context.to_dict()
            self.raw["response_debug_context"] = debug_dict
            for key, value in debug_dict.items():
                self.raw[key] = value
            if self.response_debug_context.auth_error_code and not self.raw.get("provider_error_code"):
                self.raw["provider_error_code"] = self.response_debug_context.auth_error_code
        prefix = "Responses API response failed" if event_type == "response.failed" else "Responses API error"
        super().__init__(f"{prefix}: {diagnostic}")


def _responses_provider_item_from_output(item: Any) -> dict[str, Any] | None:
    """Return opaque Responses output items safe to round-trip as input.

    This preserves encrypted reasoning state for stateless / ZDR-compatible
    operation and native function_call ids for the immediate tool-result turn.
    Assistant messages are captured separately by the Responses history path.
    """
    item_type = str(_get_attr_or_item(item, "type", "") or "").strip()
    item_id = str(_get_attr_or_item(item, "id", "") or "").strip()
    status = str(_get_attr_or_item(item, "status", "") or "").strip()
    if item_type == "reasoning":
        encrypted_content = _get_attr_or_item(item, "encrypted_content", "")
        if not encrypted_content:
            encrypted_content = _get_attr_or_item(item, "encrypted_content_delta", "")
        summary = _get_attr_or_item(item, "summary", []) or []
        if not encrypted_content and not summary:
            return None
        result: dict[str, Any] = {"type": "reasoning"}
        if item_id:
            result["id"] = item_id
        if status:
            result["status"] = status
        if encrypted_content:
            if not isinstance(encrypted_content, str):
                return None
            result["encrypted_content"] = encrypted_content
        try:
            detached_summary = _responses_detach_provider_json(summary)
        except (TypeError, ValueError, RecursionError):
            return None
        # Responses requires this field even when no public summary was emitted.
        result["summary"] = detached_summary
        return result
    if (item_type in {"tool_search_call", "tool_search_output"}
            and _get_attr_or_item(item, "execution", None) == "server"):
        # protocol/src/models.rs permits null call_id independently of the item id.
        call_id = _get_attr_or_item(item, "call_id", None)
        field = "tools" if item_type == "tool_search_output" else "arguments"
        payload = _responses_detach_provider_json(_get_attr_or_item(item, field, None))
        if ((call_id is not None and not isinstance(call_id, str))
                or (field == "tools" and (not isinstance(payload, list) or not status))):
            raise ValueError(f"provider_error_type=protocol: Invalid Responses {item_type} input")
        result = {"type": item_type, "execution": "server", "call_id": call_id, field: payload}
        if item_id:
            result["id"] = item_id
        if status:
            result["status"] = status
        encrypted = _get_attr_or_item(item, "encrypted_content", None)
        if field == "arguments" and isinstance(encrypted, str):
            result["encrypted_content"] = encrypted
        return result
    if item_type == "tool_search_call":
        call_id = _get_attr_or_item(item, "call_id", None) or item_id
        arguments = _responses_detach_provider_json(
            _get_attr_or_item(item, "arguments", None)
        )
        if not call_id or not isinstance(arguments, dict):
            raise ValueError("provider_error_type=protocol: Invalid Responses tool_search_call input")
        return {"type": item_type, "id": item_id or call_id, "call_id": call_id,
            "execution": _get_attr_or_item(item, "execution", "client"), "arguments": deepcopy(arguments),
            **({"status": status} if status else {})}
    if item_type in {"function_call", "custom_tool_call"}:
        call_id = _get_attr_or_item(item, "call_id", None)
        name = _get_attr_or_item(item, "name", None)
        input_field = "input" if item_type == "custom_tool_call" else "arguments"
        arguments = _get_attr_or_item(item, input_field, None)
        if (not isinstance(call_id, str) or not call_id.strip()
                or not isinstance(name, str) or not name.strip()
                or not isinstance(arguments, str)):
            raise ValueError(f"provider_error_type=protocol: Invalid Responses {item_type} input")
        call_id = call_id.strip()
        name = name.strip()
        result = {
            "type": item_type,
            "id": item_id or call_id,
            "call_id": call_id,
            "name": name,
            input_field: arguments,
        }
        namespace = _get_attr_or_item(item, "namespace", None)
        if namespace is not None:
            result["namespace"] = namespace
        encrypted_function_args = _get_attr_or_item(item, "encrypted_function_args", None)
        if item_type == "function_call" and encrypted_function_args is not None:
            result["encrypted_function_args"] = deepcopy(encrypted_function_args)
        if status:
            result["status"] = status
        return result
    return None


def _responses_message_from_output(item: Any) -> tuple[dict[str, Any], int | None]:
    model_dump = getattr(item, "model_dump", None)
    message = model_dump(mode="json", exclude_none=True) if callable(model_dump) else item
    detached = _responses_detach_provider_json(message)
    return detached, pop_content_token_count(detached)


def _responses_provider_items_from_response(
    response: Any, *, include_messages: bool = False,
    completed_messages: dict[str, tuple[int, dict[str, Any]]] | None = None,
) -> list[dict[str, Any]]:
    output = _get_attr_or_item(response, "output", []) or []
    if not isinstance(output, list):
        return []
    if completed_messages:
        # Codex records OutputItemDone independently of response.completed.
        # Some gateways omit already-closed messages from the terminal array.
        # Reconcile only messages, leaving tool validation to the terminal frame.
        output = list(output)
        positions = {
            _get_attr_or_item(item, "id", None): index
            for index, item in enumerate(output)
            if _get_attr_or_item(item, "type", "") == "message"
        }
        missing = []
        for item_id, (index, message) in completed_messages.items():
            if item_id in positions:
                output[positions[item_id]] = message
            else:
                missing.append((index, message))
        for index, message in sorted(missing, key=lambda entry: entry[0]):
            output.insert(index, message)
    items: list[dict[str, Any]] = []
    for item in output:
        if include_messages and _get_attr_or_item(item, "type", "") == "message":
            provider_item, _ = _responses_message_from_output(item)
        else:
            provider_item = _responses_provider_item_from_output(item)
        if provider_item is not None:
            items.append(provider_item)
    return items


def _responses_client_tool_item(item_type: str, item: Any) -> bool:
    # Server searches belong to provider history, never to a local dispatch slot.
    return item_type in {"function_call", "custom_tool_call"} or (
        item_type == "tool_search_call" and _get_attr_or_item(item, "execution", "client") == "client"
    )


def _responses_tool_calls_from_provider_items(
    provider_items: list[dict[str, Any]],
    custom_fields: dict[str, str] | None = None,
) -> list[ToolCallEvent]:
    """Recover the authoritative final Responses function-call batch."""
    tool_calls: list[ToolCallEvent] = []
    for item in provider_items:
        if item.get("type") == "tool_search_call":
            if _responses_client_tool_item(item["type"], item):
                tool_calls.append(ToolCallEvent(id=item["call_id"], name="tool_search", arguments=deepcopy(item["arguments"]), native_type="tool_search_call"))
            continue
        if item.get("type") == "custom_tool_call":
            name = item["name"]
            if not custom_fields or name not in custom_fields:
                raise ValueError("provider_error_type=protocol: Responses custom tool was not offered")
            tool_calls.append(ToolCallEvent(
                id=item["call_id"], name=name,
                arguments={custom_fields[name]: item["input"]},
            ))
            continue
        if str(item.get("type") or "") != "function_call":
            continue
        call_id = item["call_id"]
        name = item["name"]
        namespace = item.get("namespace", "")
        runtime_name = f"{namespace}__{name}" if namespace and namespace != "functions" else name
        arguments_text = item["arguments"]
        arguments_repaired = False
        try:
            arguments = json.loads(arguments_text)
        except (json.JSONDecodeError, TypeError):
            from backend.llm.json_repair import repair_tool_json

            arguments = repair_tool_json(arguments_text) or {"_raw": arguments_text}
            arguments_repaired = True
        if not isinstance(arguments, dict):
            raise ValueError("provider_error_type=protocol: Responses function arguments must be an object")
        tool_calls.append(
            ToolCallEvent(
                id=call_id,
                name=runtime_name,
                arguments=arguments,
                arguments_repaired=arguments_repaired,
                native_namespace=namespace, native_name=name,
                encrypted_function_args=deepcopy(item.get("encrypted_function_args")),
            )
        )
    return tool_calls


def _responses_provider_items_metadata(
    provider_items: list[dict[str, Any]],
) -> dict[str, Any]:
    counts: dict[str, int] = {}
    encrypted_reasoning = 0
    hashes: list[str] = []
    for item in provider_items[:64]:
        if not isinstance(item, dict):
            continue
        item_type = str(item.get("type") or "")
        if not item_type:
            continue
        counts[item_type] = counts.get(item_type, 0) + 1
        if item_type == "reasoning" and item.get("encrypted_content"):
            encrypted_reasoning += 1
            hashes.append(_short_sha256(str(item.get("encrypted_content") or "")))
    return {
        "count": len(provider_items),
        "item_counts": counts,
        "encrypted_reasoning_items": encrypted_reasoning,
        "encrypted_reasoning_hashes": hashes[:8],
    }


def _responses_message_phase_from_response(response: Any) -> str:
    output = _get_attr_or_item(response, "output", []) or []
    if not isinstance(output, list):
        return ""
    phases: list[str] = []
    for item in output:
        if str(_get_attr_or_item(item, "type", "") or "") != "message":
            continue
        phase = str(_get_attr_or_item(item, "phase", "") or "").strip()
        if phase:
            phases.append(phase[:40])
    for phase in reversed(phases):
        if phase.lower() in {"final", "final_answer"}:
            return phase
    return phases[-1] if phases else ""


def _responses_message_text_from_item(item: Any) -> str:
    content = _get_attr_or_item(item, "content", []) or []
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    text_parts: list[str] = []
    for part in content:
        part_type = str(_get_attr_or_item(part, "type", "") or "")
        if part_type in {"output_text", "text"}:
            text = _get_attr_or_item(part, "text", "")
        elif part_type == "refusal":
            text = _get_attr_or_item(part, "refusal", "")
        else:
            continue
        if isinstance(text, str) and text:
            text_parts.append(text)
    return "".join(text_parts)


def _json_to_namespace(value: Any) -> Any:
    """Recursively expose raw HTTP JSON with SDK-like attributes."""
    if isinstance(value, dict):
        return SimpleNamespace(
            **{key: _json_to_namespace(item) for key, item in value.items()}
        )
    if isinstance(value, list):
        return [_json_to_namespace(item) for item in value]
    return value


def _extract_image_result(
    value: Any,
    *,
    depth: int = 0,
    seen: set[int] | None = None,
) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if depth > 6:
        return ""
    seen_ids = seen if seen is not None else set()
    marker = id(value)
    if marker in seen_ids:
        return ""
    seen_ids.add(marker)
    if isinstance(value, (list, tuple)):
        for item in value:
            extracted = _extract_image_result(
                item,
                depth=depth + 1,
                seen=seen_ids,
            )
            if extracted:
                return extracted
        return ""
    for key in ("result", "image_data", "b64_json", "data", "url"):
        candidate = _get_attr_or_item(value, key)
        extracted = _extract_image_result(
            candidate,
            depth=depth + 1,
            seen=seen_ids,
        )
        if extracted:
            return extracted
    return ""


def _extract_response_images(response: Any) -> list[str]:
    images: list[str] = []

    def append_image(value: str) -> None:
        if value and value not in images:
            images.append(value)

    output = _get_attr_or_item(response, "output", []) or []
    for item in output:
        item_type = str(_get_attr_or_item(item, "type", ""))
        if item_type == "image_generation_call":
            image = _extract_image_result(item)
            append_image(image)
            continue
        for content in _get_attr_or_item(item, "content", []) or []:
            content_type = str(_get_attr_or_item(content, "type", ""))
            if content_type in {"output_image", "image"}:
                image = _extract_image_result(content)
                append_image(image)
    return images


_GENERATED_IMAGE_MEDIA_TYPES = {
    "image/png": (b"\x89PNG\r\n\x1a\n",),
    "image/jpeg": (b"\xff\xd8\xff",),
    "image/gif": (b"GIF87a", b"GIF89a"),
}


def _generated_image_media_type(decoded: bytes) -> str:
    if len(decoded) >= 12 and decoded.startswith(b"RIFF") and decoded[8:12] == b"WEBP":
        return "image/webp"
    for media_type, signatures in _GENERATED_IMAGE_MEDIA_TYPES.items():
        if any(decoded.startswith(signature) for signature in signatures):
            return media_type
    raise ValueError("Images API returned bytes with an unsupported image format")


def _decode_images_api_value(value: str) -> tuple[str, str]:
    """Normalize one provider image into validated base64 plus media type."""

    candidate = str(value or "").strip()
    if not candidate:
        raise ValueError("Images API returned an empty image payload")
    declared_media_type = ""
    encoded = candidate
    if candidate.lower().startswith("data:"):
        header, separator, body = candidate.partition(",")
        if not separator or ";base64" not in header.lower():
            raise ValueError("Images API returned a non-base64 data URL")
        declared_media_type = header[5:].split(";", 1)[0].strip().lower()
        encoded = body.strip()
    elif re.match(r"^https?://", candidate, re.IGNORECASE):
        raise ValueError(
            "Images API returned only a remote URL; configure the provider to return base64 image data"
        )
    max_encoded_length = ((_REMOTE_IMAGE_MAX_BYTES + 2) // 3) * 4 + 16
    if len(encoded) > max_encoded_length:
        raise ValueError("Images API returned image data that exceeds the size limit")
    try:
        decoded = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Images API returned invalid base64 image data") from exc
    if not decoded:
        raise ValueError("Images API returned an empty decoded image")
    if len(decoded) > _REMOTE_IMAGE_MAX_BYTES:
        raise ValueError("Images API returned image data that exceeds the size limit")
    media_type = _generated_image_media_type(decoded)
    if declared_media_type == "image/jpg":
        declared_media_type = "image/jpeg"
    if declared_media_type and declared_media_type != media_type:
        raise ValueError("Images API data URL media type does not match its bytes")
    return encoded, media_type


async def _download_remote_image(
    url: str,
    *,
    proxy_mode: str = "inherit",
    network_policy=None,
) -> tuple[str, str]:
    """Download a provider-returned image through a bounded SSRF-safe path."""

    current = str(url or "").strip()
    from backend.application_network import application_network_policy, application_http_client
    policy = network_policy if network_policy is not None else application_network_policy()
    client_kwargs: dict[str, Any] = {
        "follow_redirects": False,
        "timeout": httpx.Timeout(60.0),
    }
    async with application_http_client(current, policy=policy, proxy_mode=proxy_mode, **client_kwargs) as client:
        for redirect_index in range(_REMOTE_IMAGE_MAX_REDIRECTS + 1):
            permit = policy.acquire(current)
            assessment = await permit.run(lambda: asyncio.to_thread(assess_network_url, current))
            if not assessment.allowed:
                raise ValueError(
                    f"Images API remote image URL was blocked: {assessment.reason}"
                )
            proxy_url = _proxy_url_for_base_url(current, proxy_mode)
            async with client.stream(
                "GET", current, headers={"Accept": "image/*"}
            ) as response:
                peer_error = actual_peer_network_error(
                    response,
                    current,
                    proxy_url=proxy_url,
                )
                if peer_error:
                    raise ValueError(f"Images API remote image blocked: {peer_error}")
                if response.status_code in {301, 302, 303, 307, 308}:
                    location = str(response.headers.get("location") or "").strip()
                    if not location:
                        raise ValueError(
                            "Images API remote image redirect had no location"
                        )
                    if redirect_index >= _REMOTE_IMAGE_MAX_REDIRECTS:
                        raise ValueError(
                            "Images API remote image exceeded the redirect limit"
                        )
                    current = urljoin(current, location)
                    continue
                response.raise_for_status()
                declared_length = str(
                    response.headers.get("content-length") or ""
                ).strip()
                if (
                    declared_length.isdigit()
                    and int(declared_length) > _REMOTE_IMAGE_MAX_BYTES
                ):
                    raise ValueError("Images API remote image exceeds the size limit")
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    body.extend(chunk)
                    if len(body) > _REMOTE_IMAGE_MAX_BYTES:
                        raise ValueError(
                            "Images API remote image exceeds the size limit"
                        )
                decoded = bytes(body)
                if not decoded:
                    raise ValueError("Images API remote image was empty")
                media_type = _generated_image_media_type(decoded)
                declared_type = (
                    str(response.headers.get("content-type") or "")
                    .split(";", 1)[0]
                    .strip()
                    .lower()
                )
                if declared_type == "image/jpg":
                    declared_type = "image/jpeg"
                if declared_type and declared_type != media_type:
                    raise ValueError(
                        "Images API remote image Content-Type does not match its bytes"
                    )
                return base64.b64encode(decoded).decode("ascii"), media_type
    raise ValueError("Images API remote image could not be downloaded")


async def _extract_images_api_images(
    response: Any,
    *,
    proxy_mode: str = "inherit",
    network_policy=None,
) -> list[tuple[str, str]]:
    data = _get_attr_or_item(response, "data", []) or []
    if not isinstance(data, list):
        if isinstance(data, dict) or any(
            _get_attr_or_item(data, key, None) is not None
            for key in ("b64_json", "image_data", "data", "url")
        ):
            data = [data]
        else:
            raise ValueError("Images API response did not contain image data")
    images: list[tuple[str, str]] = []
    remote_url_error: ValueError | None = None
    for item in data:
        raw_value = ""
        for key in ("b64_json", "image_data", "data", "url"):
            candidate = _get_attr_or_item(item, key, "")
            extracted = _extract_image_result(candidate)
            if extracted:
                raw_value = extracted
                break
        if not raw_value:
            continue
        try:
            if re.match(r"^https?://", raw_value, re.IGNORECASE):
                normalized = await _download_remote_image(
                    raw_value,
                    proxy_mode=proxy_mode,
                    network_policy=network_policy,
                )
            else:
                normalized = _decode_images_api_value(raw_value)
        except ValueError as exc:
            if re.match(r"^https?://", raw_value, re.IGNORECASE):
                remote_url_error = exc
                continue
            raise
        if normalized not in images:
            images.append(normalized)
    if images:
        return images
    if remote_url_error is not None:
        raise remote_url_error
    raise ValueError("Images API response did not contain image data")


def _image_prompt_from_messages(messages: list[LLMMessage]) -> str:
    """Use only the latest real user text as the image-generation prompt."""

    for message in reversed(messages):
        if str(message.role or "").strip().lower() != "user":
            continue
        content = str(message.content or "")
        runtime_context = str(message.runtime_context or "").strip()
        if runtime_context:
            wrappers = (
                f"<system-reminder>\n{runtime_context}\n</system-reminder>",
                f"<system-reminder>\r\n{runtime_context}\r\n</system-reminder>",
            )
            stripped = content.lstrip()
            for wrapper in wrappers:
                if stripped.startswith(wrapper):
                    stripped = stripped[len(wrapper) :].lstrip("\r\n ")
                    break
            content = stripped
        if content.strip():
            return content.strip()
    return ""


def _extract_response_output_items(response: Any) -> list[dict[str, Any]]:
    """Return a safe structural summary of Responses output items.

    The provider may include opaque reasoning blocks with encrypted_content.
    Preserve their presence for diagnostics without copying hidden/private
    content, long tool arguments, or message text into the UI transcript.
    """
    output = _get_attr_or_item(response, "output", []) or []
    if not isinstance(output, list):
        return []
    items: list[dict[str, Any]] = []
    for index, item in enumerate(output[:64]):
        item_type = str(_get_attr_or_item(item, "type", "") or "")
        if not item_type:
            continue
        entry: dict[str, Any] = {"type": item_type, "index": index}
        item_id = str(_get_attr_or_item(item, "id", "") or "").strip()
        if item_id:
            entry["id"] = item_id
        status = str(_get_attr_or_item(item, "status", "") or "").strip()
        if status:
            entry["status"] = status
        if item_type in {"function_call", "custom_tool_call"}:
            call_id = str(_get_attr_or_item(item, "call_id", "") or "").strip()
            name = str(_get_attr_or_item(item, "name", "") or "").strip()
            if call_id:
                entry["call_id"] = call_id
            if name:
                entry["name"] = name
            arguments = _get_attr_or_item(item, "input" if item_type == "custom_tool_call" else "arguments", "")
            if isinstance(arguments, str):
                entry["arguments_chars"] = len(arguments)
        elif item_type == "message":
            role = str(_get_attr_or_item(item, "role", "") or "").strip()
            if role:
                entry["role"] = role
            phase = str(_get_attr_or_item(item, "phase", "") or "").strip()
            if phase:
                entry["phase"] = phase[:40]
            content = _get_attr_or_item(item, "content", []) or []
            if isinstance(content, list):
                entry["content_types"] = [
                    str(_get_attr_or_item(part, "type", "") or "")
                    for part in content[:16]
                    if str(_get_attr_or_item(part, "type", "") or "")
                ]
        elif item_type == "reasoning":
            summary = _get_attr_or_item(item, "summary", []) or []
            entry["summary_count"] = len(summary) if isinstance(summary, list) else 0
            entry["has_encrypted_content"] = bool(
                _get_attr_or_item(item, "encrypted_content", "") or ""
            )
        elif item_type == "web_search_call":
            action = _get_attr_or_item(item, "action", None)
            action_type = str(_get_attr_or_item(action, "type", "") or "").strip()
            if action_type:
                entry["action_type"] = action_type
        items.append(entry)
    return items


def _response_output_item_activity_metadata(item: Any) -> dict[str, Any]:
    """Keep only labels/status needed to explain provider-managed work."""

    metadata: dict[str, Any] = {}
    for field_name in ("type", "id", "name", "server_label", "status"):
        value = _safe_timeline_string(
            _get_attr_or_item(item, field_name, ""), limit=256
        )
        if value:
            metadata[field_name] = value
    tools = _get_attr_or_item(item, "tools", None)
    if isinstance(tools, list):
        metadata["tools_count"] = len(tools)
    metadata["has_error"] = bool(_get_attr_or_item(item, "error", None))
    return metadata


def _unsupported_response_output_item_types(
    response: Any, custom_fields: dict[str, str] | None = None,
) -> list[str]:
    output = _get_attr_or_item(response, "output", []) or []
    if not isinstance(output, list):
        return []
    unsupported: list[str] = []
    for item in output:
        item_type = str(_get_attr_or_item(item, "type", "") or "").strip()
        if (
            (item_type in _OPENAI_UNSUPPORTED_EXECUTABLE_OUTPUT_ITEMS
             or (item_type == "custom_tool_call" and _get_attr_or_item(item, "name", "") not in (custom_fields or {})))
            and item_type not in unsupported
        ):
            unsupported.append(item_type)
    return unsupported


_OPENAI_PROVIDER_ACTIVITY_EVENTS: dict[str, tuple[str, str, str]] = {
    "response.web_search_call.in_progress": (
        "Web search",
        "running",
        "Searching the web",
    ),
    "response.web_search_call.searching": (
        "Web search",
        "running",
        "Searching the web",
    ),
    "response.web_search_call.completed": (
        "Web search",
        "completed",
        "Web search completed",
    ),
    "response.file_search_call.in_progress": (
        "File search",
        "running",
        "Searching connected files",
    ),
    "response.file_search_call.searching": (
        "File search",
        "running",
        "Searching connected files",
    ),
    "response.file_search_call.completed": (
        "File search",
        "completed",
        "File search completed",
    ),
    "response.code_interpreter_call.in_progress": (
        "Code execution",
        "running",
        "Preparing provider code execution",
    ),
    "response.code_interpreter_call_code.delta": (
        "Code execution",
        "running",
        "Preparing provider code",
    ),
    "response.code_interpreter_call_code.done": (
        "Code execution",
        "running",
        "Provider code prepared",
    ),
    "response.code_interpreter_call.interpreting": (
        "Code execution",
        "running",
        "Running provider code",
    ),
    "response.code_interpreter_call.completed": (
        "Code execution",
        "completed",
        "Provider code execution completed",
    ),
    "response.image_generation_call.in_progress": (
        "Image generation",
        "running",
        "Preparing image generation",
    ),
    "response.image_generation_call.generating": (
        "Image generation",
        "running",
        "Generating an image",
    ),
    "response.image_generation_call.completed": (
        "Image generation",
        "completed",
        "Image generation completed",
    ),
    "response.mcp_call.in_progress": ("MCP tool", "running", "Calling an MCP tool"),
    "response.mcp_call_arguments.delta": (
        "MCP tool",
        "running",
        "Preparing an MCP tool call",
    ),
    "response.mcp_call_arguments.done": (
        "MCP tool",
        "running",
        "MCP tool call prepared",
    ),
    "response.mcp_call.completed": ("MCP tool", "completed", "MCP tool completed"),
    "response.mcp_call.failed": ("MCP tool", "failed", "MCP tool failed"),
    "response.mcp_list_tools.in_progress": (
        "MCP tools",
        "running",
        "Loading MCP tools",
    ),
    "response.mcp_list_tools.completed": ("MCP tools", "completed", "MCP tools loaded"),
    "response.mcp_list_tools.failed": (
        "MCP tools",
        "failed",
        "Loading MCP tools failed",
    ),
}

_OPENAI_OUTPUT_ITEM_ACTIVITY_PREFIXES = {
    "web_search_call": "response.web_search_call",
    "file_search_call": "response.file_search_call",
    "code_interpreter_call": "response.code_interpreter_call",
    "image_generation_call": "response.image_generation_call",
    "mcp_call": "response.mcp_call",
    "mcp_list_tools": "response.mcp_list_tools",
}

_OPENAI_UNSUPPORTED_EXECUTABLE_OUTPUT_ITEMS = frozenset(
    {
        "computer_call",
        "local_shell_call",
        "mcp_approval_request",
    }
)

_OPENAI_PASSIVE_RESPONSE_STREAM_EVENTS = frozenset(
    {
        "response.created",
        "response.in_progress",
        "response.queued",
        # Codex origin/main classifies these transport metadata events
        # separately from executable output. Turn state is captured below at
        # the HTTP/WebSocket boundary, including metadata-only routing tokens.
        "response.metadata",
        "codex.response.metadata",
        "codex.rate_limits",
        "responsesapi.websocket_timing",
    }
)

_OPENAI_UNSUPPORTED_RESPONSE_STREAM_EVENTS = frozenset(
    {
        "response.audio.delta",
        "response.audio.done",
        "response.audio.transcript.delta",
        "response.audio.transcript.done",
    }
)

_OPENAI_RESPONSE_STREAM_EVENT_TYPES = (
    frozenset(
        {
            "error",
            # Compatibility gateways have emitted this alias even though the
            # installed OpenAI SDK currently models the event as plain `error`.
            "response.error",
            "response.completed",
            "response.content_part.added",
            "response.content_part.done",
            "response.failed",
            "response.function_call_arguments.delta",
            "response.function_call_arguments.done",
            "response.custom_tool_call_input.delta",
            "response.custom_tool_call_input.done",
            "response.image_generation_call.partial_image",
            "response.incomplete",
            "response.output_item.added",
            "response.output_item.done",
            "response.output_text.annotation.added",
            "response.output_text.delta",
            "response.output_text.done",
            "response.reasoning_summary_part.added",
            "response.reasoning_summary_part.done",
            "response.reasoning_summary_text.delta",
            "response.reasoning_summary_text.done",
            "response.reasoning_text.delta",
            "response.reasoning_text.done",
            "response.refusal.delta",
            "response.refusal.done",
        }
    )
    | _OPENAI_PASSIVE_RESPONSE_STREAM_EVENTS
    | _OPENAI_UNSUPPORTED_RESPONSE_STREAM_EVENTS
    | frozenset(_OPENAI_PROVIDER_ACTIVITY_EVENTS)
)


def _openai_provider_activity(
    event_type: str,
    event: Any,
    item_metadata: dict[str, dict[str, Any]],
) -> ProviderActivityEvent | None:
    spec = _OPENAI_PROVIDER_ACTIVITY_EVENTS.get(event_type)
    if spec is None:
        return None
    label, status, message = spec
    item_id = str(_get_attr_or_item(event, "item_id", "") or "").strip()
    output_index = _get_attr_or_item(event, "output_index", None)
    metadata = (
        item_metadata.get(item_id, {})
        if item_id
        else (
            item_metadata.get(f"output_index:{output_index}", {})
            if isinstance(output_index, int)
            else {}
        )
    )
    tool_name = str(metadata.get("name") or "").strip()
    server_label = str(metadata.get("server_label") or "").strip()
    detail_parts: list[str] = []
    if server_label:
        detail_parts.append(f"Server: {server_label}")
    if tool_name:
        detail_parts.append(f"Tool: {tool_name}")
    if event_type.startswith("response.mcp_call") and tool_name:
        message = f"{message}: {tool_name}"
    count = metadata.get("tools_count")
    if event_type == "response.mcp_list_tools.completed" and isinstance(count, int):
        message = f"MCP tools loaded — {count} tool{'s' if count != 1 else ''}"
    if event_type == "response.code_interpreter_call_code.done":
        code = _get_attr_or_item(event, "code", "")
        if isinstance(code, str) and code:
            detail_parts.append(f"Code: {len(code)} characters")
    if event_type == "response.mcp_call_arguments.done":
        arguments = _get_attr_or_item(event, "arguments", "")
        if isinstance(arguments, str) and arguments:
            detail_parts.append(f"Arguments: {len(arguments)} characters")
    activity_id = item_id or (
        f"openai:{event_type.rsplit('.', 1)[0]}:{output_index}"
        if isinstance(output_index, int)
        else f"openai:{event_type.rsplit('.', 1)[0]}"
    )
    return ProviderActivityEvent(
        id=activity_id,
        kind=str(metadata.get("type") or event_type.rsplit(".", 1)[0]),
        name=label,
        status=status,
        message=message,
        detail=" · ".join(detail_parts),
        count=count if isinstance(count, int) else None,
    )


def _openai_output_item_activity(
    item: Any,
    *,
    output_index: int | None,
    item_metadata: dict[str, dict[str, Any]],
    terminal_status: str = "",
) -> ProviderActivityEvent | None:
    metadata = _response_output_item_activity_metadata(item)
    item_type = str(metadata.get("type") or "")
    prefix = _OPENAI_OUTPUT_ITEM_ACTIVITY_PREFIXES.get(item_type)
    if not prefix:
        return None
    status = str(metadata.get("status") or "").strip().lower()
    final_status = str(terminal_status or "").strip().lower()
    if metadata.get("has_error"):
        status = "failed"
    elif not status and final_status:
        status = "completed" if final_status == "completed" else "failed"
    suffix = {
        "in_progress": "in_progress",
        "searching": "searching",
        "interpreting": "interpreting",
        "generating": "generating",
        "completed": "completed",
        "failed": "failed",
    }.get(status)
    if suffix is None and status not in {"failed", "incomplete"}:
        return None
    event_type = f"{prefix}.{suffix}" if suffix is not None else ""
    item_id = str(metadata.get("id") or "")
    if item_id:
        item_metadata[item_id] = metadata
    if output_index is not None:
        item_metadata[f"output_index:{output_index}"] = metadata
    proxy_event = SimpleNamespace(
        item_id=item_id,
        output_index=output_index,
    )
    activity = (
        _openai_provider_activity(
            event_type,
            proxy_event,
            item_metadata,
        )
        if event_type
        else None
    )
    if activity is not None:
        return activity
    # Some output item types expose a failed terminal status without a
    # dedicated streaming event in the installed SDK. Keep that failure
    # visible instead of silently dropping the provider-managed operation.
    if status in {"failed", "incomplete"}:
        completed_spec = _OPENAI_PROVIDER_ACTIVITY_EVENTS.get(f"{prefix}.completed")
        label = (
            completed_spec[0]
            if completed_spec is not None
            else str(metadata.get("name") or item_type).replace("_", " ").title()
        )
        return ProviderActivityEvent(
            id=item_id or f"openai:{item_type}:{output_index}",
            kind=item_type,
            name=label,
            status="failed",
            message=(
                f"{label} incomplete" if status == "incomplete" else f"{label} failed"
            ),
        )
    return None


def _openai_terminal_output_activities(
    response: Any,
    item_metadata: dict[str, dict[str, Any]],
) -> list[ProviderActivityEvent]:
    output = _get_attr_or_item(response, "output", []) or []
    if not isinstance(output, list):
        return []
    response_status = str(_get_attr_or_item(response, "status", "") or "").strip()
    activities: list[ProviderActivityEvent] = []
    for output_index, item in enumerate(output):
        activity = _openai_output_item_activity(
            item,
            output_index=output_index,
            item_metadata=item_metadata,
            terminal_status=response_status,
        )
        if activity is not None:
            activities.append(activity)
    return activities


def _record_response_message_phase(
    phases: dict[str, str],
    *,
    item_id: str = "",
    output_index: int | None = None,
    phase: str = "",
) -> None:
    safe_phase = str(phase or "").strip()
    if not safe_phase:
        return
    if item_id:
        phases[item_id] = safe_phase
    if output_index is not None:
        phases[f"output_index:{output_index}"] = safe_phase


def _response_message_phase_for_event(event: Any, phases: dict[str, str]) -> str:
    item_id = str(_get_attr_or_item(event, "item_id", "") or "").strip()
    if item_id and item_id in phases:
        return phases[item_id]
    output_index = _get_attr_or_item(event, "output_index", None)
    if isinstance(output_index, int):
        return phases.get(f"output_index:{output_index}", "")
    return ""


def _proxy_url_for_base_url(base_url: str, proxy_mode: str = "inherit") -> str:
    return provider_proxy_url_for_base_url(
        base_url,
        proxy_mode=proxy_mode,
    )


def _normalized_openai_base_url(base_url: str) -> str:
    value = str(base_url or "https://api.openai.com/v1").strip()
    parsed = urlparse(value)
    if parsed.scheme and parsed.netloc and not parsed.path:
        # A bare host with no path at all gets the conventional OpenAI ``/v1``
        # prefix. Any explicit path the user typed — including a lone ``/`` for
        # a gateway that serves the API at its root — is their decision and must
        # survive verbatim. Stripping the slash first made the root case
        # indistinguishable from a bare host, so such a gateway could not be
        # configured at all.
        return f"{value}/v1"
    return value.rstrip("/")


_RESPONSES_PROTOCOL_ERROR_MESSAGES = {
    "missing_function_call_id": "a function-call event had no stable identifier",
    "missing_function_name": "a function-call event had no tool name",
    "duplicate_function_call_start": "a function-call item started more than once",
    "function_delta_after_done": "function arguments continued after their done event",
    "invalid_function_arguments": "function arguments were not a JSON object",
    "conflicting_function_call_done": "function-call done events disagreed",
    "terminal_function_call_mismatch": "the terminal response disagreed with streamed function calls",
    "terminal_function_call_missing": "a streamed function call was absent from the terminal response",
}


def _responses_tool_protocol_error(
    code: str,
    *,
    event_type: str,
    item_id: str = "",
    call_id: str = "",
) -> StreamEvent:
    raw: dict[str, Any] = {
        "provider": "openai_responses",
        "provider_error_type": "protocol",
        "error_type": "api",
        "event_type": event_type,
        "protocol_error_code": code,
    }
    if item_id:
        raw["item_id_hash"] = _short_sha256(item_id)
    if call_id:
        raw["call_id_hash"] = _short_sha256(call_id)
    return StreamEvent(
        type=StreamEventType.ERROR,
        content=(
            "Responses API function-call protocol violation: "
            f"{_RESPONSES_PROTOCOL_ERROR_MESSAGES.get(code, code)}."
        ),
        raw=raw,
    )


def _responses_text_key(value: Any) -> str:
    item_id = str(_get_attr_or_item(value, "item_id", "") or "").strip()
    content_index = _get_attr_or_item(value, "content_index", None)
    content_label = content_index if isinstance(content_index, int) else 0
    if item_id:
        return f"item:{item_id}:content:{content_label}"
    output_index = _get_attr_or_item(value, "output_index", None)
    output_label = output_index if isinstance(output_index, int) else 0
    return f"output:{output_label}:content:{content_label}"


def _responses_reasoning_key(value: Any) -> str:
    item_id = str(_get_attr_or_item(value, "item_id", "") or "").strip()
    summary_index = _get_attr_or_item(value, "summary_index", None)
    summary_label = summary_index if isinstance(summary_index, int) else 0
    if item_id:
        return f"item:{item_id}:summary:{summary_label}"
    output_index = _get_attr_or_item(value, "output_index", None)
    output_label = output_index if isinstance(output_index, int) else 0
    return f"output:{output_label}:summary:{summary_label}"


class OpenAIAdapter(LLMAdapter):
    """
    OpenAI / 兼容 API 适配器。

    根据 wire_api 设置自动路由到 Responses API 或 Chat Completions API。
    """

    def __init__(
        self,
        settings: LLMSettings,
        http_client: httpx.AsyncClient | None = None,
        *, network_policy=None, request_auth=None,
    ) -> None:
        if settings.aws is not None and (settings.wire_api != "responses" or settings.responses_websocket):
            raise ValueError("Amazon Bedrock uses Responses over HTTP; select wire_api=responses and disable Responses WebSocket")
        if settings.provider == "gcp" and (settings.wire_api != "responses" or settings.responses_websocket):
            raise ValueError("Google Cloud Vertex AI uses Responses over HTTP")
        self._settings = settings
        from backend.application_network import application_network_policy, application_http_client, ApplicationHttpClient
        self._application_network = network_policy if network_policy is not None else application_network_policy()
        self._bedrock_auth = None
        self._provider_request_auth = request_auth.with_network_policy(self._application_network) if request_auth is not None else None
        self._content_item_kinds_enabled = True
        self._default_headers = {
            str(key): str(value)
            for key, value in tuple(getattr(settings, "default_headers", ()) or ())
            if str(key).strip()
        }
        self._query_params: tuple[tuple[str, str], ...] = tuple(
            (str(key), str(value))
            for key, value in tuple(getattr(settings, "query_params", ()) or ())
            if str(key).strip()
        )
        raw_idle_ms = getattr(settings, "stream_idle_timeout_ms", None)
        self._stream_idle_timeout_seconds: float = (
            max(0.001, float(raw_idle_ms) / 1000.0)
            if isinstance(raw_idle_ms, (int, float)) and not isinstance(raw_idle_ms, bool) and raw_idle_ms > 0
            else 300.0
        )
        raw_ws_connect_ms = getattr(settings, "websocket_connect_timeout_ms", None)
        self._websocket_connect_timeout_seconds: float | None = (
            max(0.001, float(raw_ws_connect_ms) / 1000.0)
            if isinstance(raw_ws_connect_ms, (int, float)) and not isinstance(raw_ws_connect_ms, bool) and raw_ws_connect_ms > 0
            else None
        )
        raw_req_retries = getattr(settings, "request_max_retries", None)
        self._request_max_retries: int | None = (
            min(100, max(0, int(raw_req_retries)))
            if isinstance(raw_req_retries, int) and not isinstance(raw_req_retries, bool)
            else None
        )
        raw_stream_retries = getattr(settings, "stream_max_retries", None)
        self._stream_max_retries: int | None = (
            min(100, max(0, int(raw_stream_retries)))
            if isinstance(raw_stream_retries, int) and not isinstance(raw_stream_retries, bool)
            else None
        )
        self._owns_http_client = http_client is None
        self._closed = False
        self._responses_websocket = ResponsesWebSocketPool(policy=self._application_network)
        self._responses_side_pools: set[ResponsesWebSocketPool] = set()
        self._responses_turn_states: dict[tuple[str, ...], str] = {}
        self._remote_compaction_support: str | None = None
        self._compaction_image_budget = True
        self._compaction_stream_max_retries: int | None = self._stream_max_retries
        self._retain_client_developer_messages = False
        self._retain_client_tool_outputs = True
        self._interrupt_on_cancel = False
        self._interrupt_on_cancel_configured = False
        self._session_warmups: dict[tuple[str, ...], tuple[asyncio.Task, float, str]] = {}
        self._session_warmup_tasks: dict[asyncio.Task, tuple[str, ...]] = {}
        self._http_client: httpx.AsyncClient | None = http_client
        # Optional chat fields this gateway answered 400 for. Remembered so the
        # rejection is paid once per adapter, not on every turn.
        self._chat_unsupported_fields: set[str] = set()
        if http_client is None:
            http_options: dict[str, Any] = {}
            if request_auth is not None:
                http_options["auth"] = self._provider_request_auth
            elif settings.command_auth is not None:
                from backend.llm.command_auth import CommandBearerAuth
                http_options["auth"] = CommandBearerAuth(dict(settings.command_auth), network_policy=self._application_network)
                self._provider_request_auth = http_options["auth"]
            if settings.aws is not None:
                from backend.llm.bedrock import BedrockRequestAuth
                http_options["auth"] = BedrockRequestAuth(settings.aws, api_key=settings.api_key,
                    proxy_mode=settings.proxy_mode, base_url=settings.base_url,
                    **({"network_policy": self._application_network} if self._application_network.managed else {}),
                    explicit_authorization=any(key.lower() == "authorization" for key in self._default_headers))
                self._bedrock_auth = http_options["auth"]
            # Source 37103d7f: Config::http_client_factory protects gateway
            # credential exports; model-provider/request_setup::resolve_request
            # selects ClientRedirectPolicy::Reject for the same provider.
            gateway_export = (settings.gateway_oauth or {}).get("credential_export") is not None
            http_client = application_http_client(_normalized_openai_base_url(settings.base_url),
                policy=self._application_network, proxy_mode=settings.proxy_mode,
                source_options=SourceHttpOptions(sensitive_header_protection=gateway_export),
                follow_redirects=not gateway_export, **http_options)
            self._http_client = http_client
        elif self._application_network.managed:
            self._http_client = ApplicationHttpClient(self._application_network, lambda _url: http_client, owns_clients=False)
            self._owns_http_client = True

    def configure_content_item_kinds(self, enabled: bool) -> None:
        self._content_item_kinds_enabled = enabled

    def configure_interrupt_on_cancel(self, enabled: bool) -> None:
        self._interrupt_on_cancel = bool(enabled)
        self._interrupt_on_cancel_configured = True

    def _interrupt_on_cancel_enabled(self, metadata: Mapping[str, Any] | None = None) -> bool:
        if isinstance(metadata, Mapping) and isinstance(metadata.get("interrupt_on_cancel"), bool):
            return bool(metadata["interrupt_on_cancel"])
        return bool(self._interrupt_on_cancel)

    def _ws_interrupt_on_cancel_enabled(self, metadata: Mapping[str, Any] | None = None) -> bool:
        if isinstance(metadata, Mapping) and isinstance(metadata.get("interrupt_on_cancel"), bool):
            return bool(metadata["interrupt_on_cancel"])
        if self._interrupt_on_cancel_configured:
            return bool(self._interrupt_on_cancel)
        return True

    async def _cancel_responses_http_in_flight(
        self,
        response_id: str,
        *,
        headers: Mapping[str, str],
        target_url: str,
        timeout_seconds: float = 1.0,
    ) -> bool:
        """Issue a bounded cancellation request for an in-flight HTTP response."""
        clean_id = str(response_id or "").strip()
        if not clean_id or self._http_client is None:
            return False
        cancel_url = f"{target_url.rstrip('/')}/{clean_id}/cancel"
        cancel_headers = {
            k: v for k, v in headers.items()
            if str(k).lower() not in {"accept", "content-encoding", "content-length"}
        }
        try:
            async with asyncio.timeout(max(0.05, float(timeout_seconds))):
                resp = await self._http_client.post(cancel_url, headers=cancel_headers)
                return 200 <= resp.status_code < 300
        except BaseException:
            return False

    async def bind_responses_session(
        self, previous: ResponsesWebSocketSession | None,
    ) -> ResponsesWebSocketSession | None:
        """Attach a fresh desktop adapter to its loaded thread before first use."""
        if self._settings.wire_api != "responses" or not self._settings.responses_websocket:
            if previous is not None:
                await previous.aclose()
            return None
        policy = self._application_network
        owner = (self._settings.provider, self._responses_url(), policy.controller, policy.generation)
        if previous is not None and (previous.closed or previous.owner != owner):
            await previous.aclose()
            previous = None
        session = previous or ResponsesWebSocketSession(owner)
        self._responses_websocket.bind_session(session)
        return session

    def try_fallback_transport(self) -> bool:
        if self._settings.wire_api != "responses" or not self._settings.responses_websocket or self._responses_websocket.http_only:
            return False
        self._responses_websocket.session.fallback_to_http = True
        return True

    @property
    def responses_stream_transport(self) -> str | None:
        if self._settings.wire_api != "responses":
            return None
        return "websocket" if self._settings.responses_websocket and not self._responses_websocket.http_only else "http"

    @property
    def supports_session_prewarm(self) -> bool:
        return self.responses_stream_transport == "websocket"

    @staticmethod
    def _warmup_key(owner):
        return (owner[0], owner[1], owner[3]) if owner is not None else None

    def session_prewarm_needed(self, metadata):
        if self._closed or not self.supports_session_prewarm or self._responses_websocket.session.startup_prewarm_attempted:
            return False
        from websockets.protocol import State

        key = self._warmup_key(self._responses_turn_owner(metadata))
        idle = self._responses_websocket.idle.get(key)
        pending = self._session_warmups.get(key)
        return key is not None and not (pending is not None and pending[2] == "prompt" and not pending[0].done()) and not (
            idle is not None and self._warmup_key(idle.owner) == key and idle.response_id and idle.socket.state == State.OPEN)

    def _schedule_session_warmup(self, metadata, kind, operation):
        if self._closed or not self.supports_session_prewarm:
            return None
        owner = self._responses_turn_owner(metadata)
        key = self._warmup_key(owner)
        if key is None or not owner[1]:
            return None
        previous = self._session_warmups.get(key)
        if previous is not None and previous[2] == kind and not previous[0].done():
            return previous[0]
        idle = self._responses_websocket.idle.get(key)
        if idle is not None and self._warmup_key(idle.owner) == key and (kind == "connect" or idle.response_id):
            from websockets.protocol import State

            if idle.socket.state == State.OPEN:
                return None

        async def prepare():
            if previous is not None:
                await previous[0]
            try:
                timeout_s = self._websocket_connect_timeout_seconds or 10.0
                async with asyncio.timeout(timeout_s):
                    await operation(owner)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                # Prewarm is optional setup; the real request retains the
                # normal retry/error path. Do not log credential-bearing URLs.
                logger.info("Model session %s prewarm unavailable (%s)", kind, type(error).__name__)

        task = asyncio.create_task(prepare(), name=f"model-session-{kind}:{owner[1]}")
        self._session_warmups[key] = (task, previous[1] if previous is not None and not previous[0].done() else time.monotonic(), kind)
        self._session_warmup_tasks[task] = key
        def settled(done):
            self._session_warmup_tasks.pop(done, None)
            current = self._session_warmups.get(key)
            if current is not None and current[0] is done:
                self._session_warmups.pop(key)
            if not done.cancelled():
                done.exception()
        task.add_done_callback(settled)
        return task

    async def _consume_session_warmup(self, owner):
        pending = self._session_warmups.pop(self._warmup_key(owner), None)
        if pending is None:
            return
        task, started, _ = pending
        try:
            if task.done():
                task.result()
            else:
                await asyncio.wait_for(asyncio.shield(task), max(0, 10 - (time.monotonic() - started)))
        except TimeoutError:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        except asyncio.CancelledError:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise

    async def close_thread_session(self, thread_id):
        warmups = [task for task, key in self._session_warmup_tasks.items() if key[1] == thread_id]
        for key in tuple(self._session_warmups):
            if key[1] == thread_id:
                self._session_warmups.pop(key)
        for task in warmups:
            task.cancel()
        await asyncio.gather(*warmups, return_exceptions=True)
        await self._responses_websocket.close_thread(thread_id)

    def schedule_session_preconnect(self, metadata):
        metadata = dict(metadata)
        async def connect_session(owner):
            base = {**self._responses_headers(), "OpenAI-Beta": WEBSOCKET_BETA,
                **_responses_identity_headers(_responses_client_metadata(metadata))}
            if self._use_responses_lite(self._settings.model):
                from backend.llm.responses_lite import RESPONSES_LITE_HEADER
                base[RESPONSES_LITE_HEADER] = "true"
            headers = await emit_provider_lifecycle_headers(metadata, base)
            url = urlparse(self._responses_url())
            ws_url = url._replace(scheme="wss" if url.scheme == "https" else "ws").geturl()
            request = self._responses_websocket.request(owner)
            async def handshake(status, response_headers):
                self._remember_responses_turn_state(metadata, response_headers)
            try:
                await request.preconnect(url=ws_url, headers=headers, proxy=None, on_handshake=handshake,
                    proxy_resolver=lambda destination: _proxy_url_for_base_url(
                        destination.replace("wss://", "https://", 1).replace("ws://", "http://", 1), self._settings.proxy_mode) or None,
                    open_timeout=self._websocket_connect_timeout_seconds)
            finally:
                await request.aclose()
        return self._schedule_session_warmup(metadata, "connect", connect_session)

    def schedule_session_prewarm(self, messages, tools, metadata):
        if not self.session_prewarm_needed(metadata):
            return None
        # The canonical request builder detaches provider input and tools now,
        # before the foreground appends its next admitted user input.
        metadata = dict(metadata)
        source = metadata.get("_source_responses_metadata", {})
        if self._responses_websocket.session.owner:
            # A desktop thread's startup request precedes turn admission. Even on
            # resume, the only message in that prefix is the session base. Keep
            # explicit SDK prewarms free to supply their own replay baseline.
            messages = messages[:1] if messages and messages[0].role == "system" else []
            source = {"session_id": metadata.get("session_id"), "thread_id": metadata.get("thread_id"),
                "turn_id": "", "model": self._settings.model,
                **{key: source[key] for key in ("thread_source", "agent_name", "reasoning_effort",
                    "window_id", "window_number", "context_window_id",
                    "sandbox", "sandbox_mode", "auto_review_enabled", "node_repl_auto_review_required", "node_repl_disabled",
                    "history_initialization", "forked_from_thread_id", "forked_from_ordinal_exclusive") if key in source}}
        metadata["_source_responses_metadata"] = {**source, "request_kind": "prewarm"}
        payload, _, _ = self._responses_request_payload(messages, tools, metadata)
        async def warm_session(owner):
            request = self._responses_websocket.request(owner)
            stream = self._emit_responses_websocket_events(payload, request=request,
                metadata=metadata, wire_payload_sink=None, warmup=True)
            try:
                async for _ in stream:
                    pass
                request.accepted = bool(request.response and request.response.get("status") == "completed"
                    and isinstance(request.response.get("output"), list))
            finally:
                await _close_async_iterator(stream)
                await request.aclose()
        task = self._schedule_session_warmup(metadata, "prompt", warm_session)
        if task is not None and self._responses_websocket.session.owner:
            # The first real request must proceed directly even when the
            # optional startup request failed or the peer dropped its socket.
            self._responses_websocket.session.startup_prewarm_attempted = True
        return task

    async def transcribe_audio(self, content: bytes, *, filename: str, model: str, language: str = "", prompt: str = "") -> str:
        headers = {key: value for key, value in self._images_headers().items() if key.lower() != "content-type"}
        data = {"model": model, "response_format": "json"}
        if language:
            data["language"] = language
        if prompt:
            data["prompt"] = prompt
        url = self._append_query_params(
            _normalized_openai_base_url(self._settings.base_url) + "/audio/transcriptions"
        )
        mime = "audio/webm" if filename.lower().endswith(".webm") else mimetypes.guess_type(filename)[0] or "application/octet-stream"
        max_retries = self._request_max_retries if self._request_max_retries is not None else 0
        attempt = 0
        while True:
            try:
                response = await self._http_client.post(
                    url,
                    headers=headers,
                    files={"file": (filename, content, mime)},
                    data=data,
                    timeout=90,
                )
                response.raise_for_status()
                return str(response.json()["text"])
            except Exception as exc:
                classification = classify_llm_error(exc)
                if not classification.retryable or attempt >= max_retries:
                    raise
                delay = retry_after_seconds(exc, default=None)
                if delay is None:
                    delay = 0.25 * (2 ** attempt)
                attempt += 1
                await asyncio.sleep(min(float(delay), 30.0))

    async def aclose(self) -> None:
        """Close adapter-owned network resources exactly once.

        A client injected by an embedder may be shared across adapters and
        remains the caller's responsibility.
        """
        if self._closed:
            return
        self._closed = True
        warmups, self._session_warmup_tasks = self._session_warmup_tasks, {}
        self._session_warmups.clear()
        for task in warmups:
            task.cancel()
        await asyncio.gather(*warmups, return_exceptions=True)
        self._responses_turn_states.clear()
        await asyncio.gather(
            self._responses_websocket.aclose(),
            *(pool.aclose() for pool in tuple(self._responses_side_pools)),
        )
        if not self._owns_http_client:
            return
        http_client = self._http_client
        self._http_client = None
        if http_client is not None:
            await http_client.aclose()
        if self._bedrock_auth is not None:
            await self._bedrock_auth.aclose()

    @property
    def capabilities(self) -> ProviderCapabilities:
        capabilities = capabilities_from_openai_settings(
            self._settings,
            provider=self._settings.provider,
        )
        if self._remote_compaction_support is not None:
            capabilities = replace(capabilities, native_compaction=self.remote_compaction_v2)
        policy = getattr(self, "_reasoning_policy", None)
        if isinstance(policy, ReasoningPolicy):
            levels = policy.levels or capabilities.reasoning_effort_levels
            return replace(capabilities, reasoning_effort_levels=levels,
                reasoning_effort_wire_map=reasoning_effort_wire_map(capabilities.model, levels, capabilities.wire_api),
                configured_reasoning_effort=policy.level, effective_reasoning_effort=policy.level,
                wire_reasoning_effort=policy.wire_level, wire_reasoning_effort_levels=policy.wire_levels)
        return capabilities

    def apply_reasoning_policy(self, policy: ReasoningPolicy) -> None:
        super().apply_reasoning_policy(policy)
        self._settings = replace(
            self._settings,
            reasoning_effort=policy.wire_level,
            reasoning_effort_levels=policy.wire_levels,
        )

    def _reasoning_explicitly_off(self, *, model: str | None = None) -> bool:
        selected_model = str(self._settings.model or "").strip()
        wire_model = str(model or selected_model).strip()
        if selected_model and wire_model != selected_model:
            return False
        policy = getattr(self, "_reasoning_policy", None)
        if isinstance(policy, ReasoningPolicy):
            return policy.level == "off" and not policy.wire_level
        return str(self._settings.reasoning_effort or "").strip().lower() == "off"

    @property
    def native_context_origin(self) -> str:
        return responses_context_origin(_normalized_openai_base_url(self._settings.base_url)) if self._settings.wire_api == "responses" else ""

    def validate_context(self, messages: list[LLMMessage]) -> None:
        super().validate_context(messages)
        if self._settings.wire_api != "responses":
            for message in messages:
                if message.role == "user":
                    message.user_text_parts()

    def configure_remote_compaction(
        self,
        support: str,
        *,
        charge_images: bool = True,
        retain_client_developer_messages: bool | None = None,
        retain_client_tool_outputs: bool | None = None,
        stream_max_retries: int | None = None,
    ) -> None:
        if support not in {"unsupported", "v2"}:
            raise ValueError("Provider capabilities.remote_compaction must be unsupported or v2")
        if support == "v2" and self._settings.wire_api != "responses":
            raise ValueError("Remote compaction V2 requires the Responses API")
        self._remote_compaction_support = support
        self._compaction_image_budget = charge_images
        if retain_client_developer_messages is not None:
            self._retain_client_developer_messages = bool(retain_client_developer_messages)
        if retain_client_tool_outputs is not None:
            self._retain_client_tool_outputs = bool(retain_client_tool_outputs)
        if stream_max_retries is not None and not isinstance(stream_max_retries, bool):
            self._compaction_stream_max_retries = max(0, int(stream_max_retries))

    @property
    def remote_compaction_v2(self) -> bool:
        return (self._remote_compaction_support == "v2" and self._settings.native_compaction is not False
            and not is_gpt_image_model(self._settings.model))

    def compaction_identity(self) -> tuple:
        settings = self._settings
        auth = self._provider_request_auth
        return (settings.provider, self.native_context_origin, settings.model, settings.comp_hash,
            settings.api_key, tuple(settings.default_headers), id(auth))

    def has_compaction_route(self, metadata) -> bool:
        return self._responses_turn_owner(metadata) in self._responses_turn_states

    async def compact_context_v2(self, messages, *, tools=None, metadata=None, turn_context=None, background=False,
                                 prepared=None, on_retry=None):
        if not self.remote_compaction_v2:
            raise ValueError("Remote compaction V2 is not enabled for this provider")
        from backend.llm.compaction_v2 import compact

        return await compact(self, messages, tools=tools, metadata=metadata,
            turn_context=turn_context, background=background, prepared=prepared, on_retry=on_retry)

    async def compact_context(
        self, messages: list[LLMMessage], *, turn_context: LLMTurnContext | None = None,
    ) -> LLMMessage:
        self.validate_context(messages)
        if not self.capabilities.native_compaction:
            raise ValueError("Native compaction is not enabled for this Responses provider")
        # Capture request choices once. A later policy/model selection cannot
        # change the model, endpoint or headers between retries of this call.
        settings = self._settings
        instructions, input_messages = _split_responses_instructions(messages)
        payload: dict[str, Any] = {"model": settings.model, "input": self._build_responses_input(input_messages)}
        if instructions:
            payload["instructions"] = instructions
        base_url = _normalized_openai_base_url(settings.base_url)
        headers = self._responses_headers()
        options = SideQueryOptions(
            operation="compact",
            enable_prompt_cache=False,
            max_retries=(self._request_max_retries if self._request_max_retries is not None else 2),
            query_source="compact",
        )

        async def complete(_messages: list[LLMMessage], *, context: LLMSideCallContext) -> LLMMessage:
            self.annotate_side_call(context, provider=settings.provider, model_id=settings.model)
            metadata = context.request_metadata()
            sent, request_headers = await self._prepare_http_request(payload, metadata=metadata, base_headers=headers)
            compact_url = self._append_query_params(f"{base_url}/responses/compact")
            async with _openai_http_stream(
                self._http_client, "POST", compact_url, headers=request_headers, json_payload=sent,
                request_auth=self._provider_request_auth,
            ) as response:
                await emit_provider_lifecycle_response(metadata, response.status_code, response.headers)
                await self._responses_http_raise_for_status(response)
                await response.aread()
                data = response.json()
            self.record_non_stream_usage(
                data.get("usage"), model_id=str(sent["model"]), provider=settings.provider,
                input_includes_cache_read=True, input_includes_cache_write=True, context=context,
            )
            window = validate_compaction_window({
                "type": NATIVE_COMPACTION_TYPE, "origin": responses_context_origin(base_url),
                "model": str(sent["model"]), "response_id": data.get("id", ""), "output": data.get("output"),
                "compaction_model_hash": settings.comp_hash,
            })
            context.record["compaction_output_items"] = len(window["output"])
            return LLMMessage(role="assistant", provider_items=[window])

        return await self._run_auxiliary_call(messages, options=options, turn_context=turn_context, complete=complete)

    async def stream_chat(
        self,
        messages: list[LLMMessage],
        tools: list[dict[str, Any]] | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """
        流式调用 LLM。根据 wire_api 路由到对应 API。
        """
        self.validate_context(messages)
        if is_gpt_image_model(self._settings.model):
            stream = self._stream_images_api(messages, metadata=metadata)
        elif self._settings.wire_api == "responses":
            stream = self._stream_responses_api(messages, tools, metadata=metadata)
        else:
            stream = self._stream_chat_completions(messages, tools, metadata=metadata)
        try:
            async for event in stream:
                yield event
        finally:
            await _close_async_iterator(stream)

    async def simple_chat(
        self,
        messages: list[LLMMessage],
        *,
        max_tokens: int | None = None,
    ) -> str:
        """非流式调用，用于摘要、压缩等内部任务。"""
        return await self._simple_chat_with_context(
            messages,
            max_tokens=max_tokens,
            context=None,
        )

    async def _side_query_chat(
        self,
        messages: list[LLMMessage],
        *,
        context: LLMSideCallContext,
    ) -> str:
        return await self._simple_chat_with_context(
            messages,
            max_tokens=context.options.max_tokens,
            context=context,
        )

    async def _simple_chat_with_context(
        self,
        messages: list[LLMMessage],
        *,
        max_tokens: int | None,
        context: LLMSideCallContext | None,
    ) -> str:
        self.validate_context(messages)
        side_options = context.options if context is not None else None
        explicit_side_model = str(side_options.model_override or "").strip() if side_options is not None else ""
        side_model = (
            explicit_side_model
            if explicit_side_model
            else (
                self.small_fast_model_id()
                if side_options is not None and side_options.use_small_fast_model
                else self._settings.model
            )
        )
        _reject_dedicated_image_agent_model(side_model)
        self.annotate_side_call(
            context,
            provider=str(self._settings.provider or "openai"),
            model_id=side_model,
        )
        if self._settings.wire_api == "responses":
            return await self._simple_responses_api(
                messages,
                max_tokens=max_tokens,
                context=context,
            )
        else:
            return await self._simple_chat_completions(
                messages,
                max_tokens=max_tokens,
                context=context,
            )

    def supports_hosted_web_search(self) -> bool:
        from backend.llm.provider_contracts import hosted_web_search_supported

        return hosted_web_search_supported(
            wire_api=self._settings.wire_api,
            base_url=self._settings.base_url,
            declared=self._settings.supports_hosted_web_search,
        )

    def _use_responses_lite(self, model: str) -> bool:
        spec = self.provider_adapter_spec
        definition = spec.model if spec is not None else None
        if definition is not None and definition.id == model and "use_responses_lite" in definition.extra:
            return definition.extra["use_responses_lite"] is True
        policy = self.model_request_policy()
        return policy.model == model and policy.use_responses_lite

    def _apply_responses_request_prefix(self, payload: dict[str, Any], *, model: str) -> None:
        from backend.llm.responses_input import (
            base_instruction_response_item, prepare_content_item_metadata, response_prefix_namespace,
        )
        lite = self._use_responses_lite(model)
        if lite:
            from backend.llm.responses_lite import prepare_responses_lite_request
            prepare_responses_lite_request(payload)
        else:
            instructions = payload.pop("instructions", "")
            if instructions:
                namespace = response_prefix_namespace(payload.get("client_metadata"))
                payload["input"] = [base_instruction_response_item(instructions, namespace), *payload["input"]]
        payload["input"] = prepare_content_item_kinds(
            prepare_content_item_metadata(payload["input"], lite=lite),
            enabled=self._content_item_kinds_enabled,
        )

    def hosted_web_search_supports_cached(self) -> bool:
        return self.supports_hosted_web_search()

    def hosted_web_search_supports_indexed(self) -> bool:
        return self.supports_hosted_web_search()

    def _apply_model_request_options(self, payload: dict[str, Any], *, model: str, responses: bool,
        disable_reasoning: bool = False, allow_final_output_schema: bool = True) -> None:
        if self._settings.provider == "gcp" and responses and "reasoning" in payload:
            payload["reasoning"].pop("summary", None)
            if not payload["reasoning"]:
                payload.pop("reasoning")
        policy = self.model_request_policy()
        if policy.model != model:
            return
        native_effort = policy.responses_reasoning_effort if responses and not disable_reasoning else None
        if native_effort is not None:
            # core/client.rs::build_reasoning always serializes an object,
            # even when both optional fields are absent.
            payload["reasoning"] = {"effort": native_effort} if native_effort else {}
        if responses and policy.reasoning_summary is not None:
            reasoning = payload.setdefault("reasoning", {})
            if self._settings.provider != "gcp" and policy.supports_reasoning_summary_parameter and policy.reasoning_summary != "none" and not disable_reasoning:
                reasoning["summary"] = policy.reasoning_summary
            else:
                reasoning.pop("summary", None)
            if not reasoning and native_effort is None:
                payload.pop("reasoning")
        if policy.verbosity is not None:
            if responses:
                payload.setdefault("text", {})["verbosity"] = policy.verbosity
            else:
                payload["verbosity"] = policy.verbosity
        if allow_final_output_schema and policy.final_output_json_schema is not None:
            schema = {"name": "codex_output_schema", "strict": policy.final_output_json_schema_strict, "schema": policy.final_output_json_schema}
            if responses:
                payload.setdefault("text", {}).setdefault("format", {"type": "json_schema", **schema})
            else:
                payload.setdefault("response_format", {"type": "json_schema", "json_schema": schema})
        tier = policy.service_tier_for_request(self.current_service_tier())
        if self._settings.aws is not None and tier not in policy.service_tiers:
            tier = None
        if tier is not None:
            payload["service_tier"] = tier

    def _model_prompt_cache_key(self, default: str, *, model: str) -> str:
        policy = self.model_request_policy()
        return policy.prompt_cache_key_override if policy.model == model and policy.prompt_cache_key_override is not None else default

    async def _create_responses_request(
        self,
        kwargs: dict[str, Any],
        *,
        metadata: dict[str, Any] | None = None,
        wire_payload_sink: dict[str, Any] | None = None,
        websocket_request: ResponsesWebSocketRequest | None = None,
    ) -> Any:
        cleaned_kwargs = _strip_openai_unsupported_fields(kwargs)
        kwargs.clear()
        kwargs.update(cleaned_kwargs)
        hook_kwargs = {"metadata": metadata} if metadata is not None else {}
        if kwargs.get("stream"):
            if websocket_request is not None:
                return self._emit_responses_websocket_events(
                    kwargs, request=websocket_request,
                    metadata=metadata, wire_payload_sink=wire_payload_sink,
                )
            return self._emit_responses_http_stream_events(
                kwargs,
                wire_payload_sink=wire_payload_sink,
                **hook_kwargs,
            )
        return await self._create_responses_http(
            kwargs,
            wire_payload_sink=wire_payload_sink,
            **hook_kwargs,
        )

    def _append_query_params(self, url: str) -> str:
        if not self._query_params:
            return url
        parsed = urlsplit(url)
        existing = parse_qsl(parsed.query, keep_blank_values=True)
        existing_keys = {key for key, _ in existing}
        merged = list(existing)
        for key, value in self._query_params:
            if key not in existing_keys:
                merged.append((key, value))
        return urlunsplit(parsed._replace(query=urlencode(merged, doseq=True)))

    def _responses_url(self) -> str:
        base_url = _normalized_openai_base_url(self._settings.base_url)
        return self._append_query_params(f"{base_url}/responses")

    def _images_url(self, operation: str) -> str:
        base_url = urlsplit(str(self._settings.base_url or "https://api.openai.com/v1").strip())
        base_path = base_url.path if base_url.path else "/v1"
        return self._append_query_params(
            urlunsplit(base_url._replace(path=f"{base_path.rstrip('/')}/images/{operation}"))
        )

    async def standalone_web_search(self, payload: dict[str, Any], *, metadata=None) -> dict[str, Any]:
        """Execute the native extension route using this issuing provider's auth and transport."""
        from email.utils import parsedate_to_datetime
        from http import HTTPStatus
        import random

        def debug_string(value: str) -> str:
            # Source TransportError::Http displays Option<String> with Rust Debug.
            escaped = {"\0": r"\0", "\t": r"\t", "\r": r"\r", "\n": r"\n", '"': r'\"', "\\": r"\\"}
            return '"' + "".join(escaped.get(char, char if char.isprintable()
                else "\\u{" + format(ord(char), "x") + "}") for char in value) + '"'

        def source_retry_deadline(response_headers) -> float | None:
            # RetryAfter samples wall time before the monotonic receipt instant.
            now, received_at = time.time(), time.monotonic()
            value = str(response_headers.get("retry-after", "")).strip()
            if value and value.isascii() and value.isdigit():
                digits = value.lstrip("0") or "0"
                if len(digits) > 20 or (len(digits) == 20 and digits > "18446744073709551615"):
                    return None
                seconds = int(digits)
                delay = seconds
            else:
                # httpdate accepts the three HTTP date formats, rather than the
                # broader email-date or floating-point delay grammar.
                weekday = r"(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)"
                month = r"(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)"
                formats = (
                    weekday + r", [0-9]{2} " + month + r" [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT",
                    r"(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), [0-9]{2}-"
                        + month + r"-[0-9]{2}[\x00-\x7f][0-9]{2}:[0-9]{2}:[0-9]{2} GMT",
                    weekday + r" " + month + r" (?: [0-9]|[0-9]{2}) [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4}",
                )
                if not any(re.fullmatch(pattern, value) for pattern in formats):
                    return None
                try:
                    if "-" in value:
                        suffix = value.split(", ", 1)[1]
                        year = int(suffix[7:9])
                        value = value.split(", ", 1)[0] + ", " + suffix[:9] + " " + suffix[10:]
                    date = parsedate_to_datetime(value)
                    if "-" in value:
                        date = date.replace(year=year + (2000 if year < 70 else 1900))
                    if ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")[date.weekday()] != value[:3]:
                        return None
                    if date.tzinfo is None:
                        from datetime import timezone
                        date = date.replace(tzinfo=timezone.utc)
                    timestamp = date.timestamp()
                    if timestamp < 0:
                        return None
                    delay = max(0.0, timestamp - now)
                except (TypeError, ValueError, OverflowError):
                    return None
            # std::time::Instant::checked_add rejects durations beyond its
            # signed seconds representation, including u64::MAX seconds.
            if delay > 2 ** 63 - 1 - received_at:
                return None
            return received_at + delay

        sent_payload, headers = await self._prepare_http_request(payload, metadata=metadata,
            base_headers=self._images_headers())
        turn_metadata = extension_turn_metadata(metadata, configured=self._settings.responses_api_metadata,
            model=self._settings.model, reasoning_effort=self.current_reasoning_effort())
        if turn_metadata:
            headers["x-codex-turn-metadata"] = turn_metadata
        url = self._append_query_params(f"{_normalized_openai_base_url(self._settings.base_url)}/alpha/search")
        if self._http_client is None:
            raise RuntimeError("OpenAI HTTP client is not initialized")
        # EndpointSession executes the provider's transport policy. This route
        # never uses the auxiliary-model retry owner or provider error envelopes.
        retries = self._request_max_retries if self._request_max_retries is not None else 4
        attempt = 0
        while True:
            delay = None
            try:
                async with _openai_http_stream(self._http_client, "POST", url,
                        headers=headers, json_payload=sent_payload) as response:
                    retry_deadline = source_retry_deadline(response.headers)
                    await emit_provider_lifecycle_response(metadata,
                        int(getattr(response, "status_code", 200) or 200), getattr(response, "headers", {}))
                    raw_body = await response.aread()
                    if not 200 <= response.status_code < 300:
                        try:
                            body = "Some(" + debug_string(raw_body.decode("utf-8")) + ")"
                        except UnicodeDecodeError:
                            body = "None"
                        try:
                            reason = HTTPStatus(response.status_code).phrase
                        except ValueError:
                            reason = "<unknown status code>"
                        error = httpx.HTTPStatusError(f"http {response.status_code} {reason}: {body}",
                            request=response.request, response=response)
                        delay = max(0.0, retry_deadline - time.monotonic()) if retry_deadline is not None else None
                        raise error
                    try:
                        return json.loads(raw_body.decode("utf-8"))
                    except (ValueError, UnicodeDecodeError) as error:
                        raise ValueError(f"stream error: failed to decode search response: {error}") from error
            except SourceTransportError as error:
                if not error.retryable or attempt >= retries:
                    raise
                if error.retry_deadline is not None:
                    delay = max(0.0, error.retry_deadline - time.monotonic())
            except httpx.HTTPStatusError as error:
                if not 500 <= error.response.status_code < 600 or attempt >= retries:
                    raise
            except httpx.TransportError as error:
                if attempt >= retries:
                    if isinstance(error, httpx.TimeoutException):
                        raise TimeoutError("timeout") from error
                    prefix = "connection failed" if isinstance(error, httpx.ConnectError) else "network error"
                    raise RuntimeError(f"{prefix}: {error}") from error
            if delay is None:
                maximum_millis = 2 ** 64 - 1
                raw_millis = min(maximum_millis, 200 * (2 ** attempt))
                delay = min(maximum_millis, int(raw_millis * random.uniform(0.9, 1.1))) / 1000
            attempt += 1
            await asyncio.sleep(delay)

    def _responses_headers(self) -> dict[str, str]:
        headers = self._openai_transport_headers()
        headers.update(self._default_headers)
        return headers

    @staticmethod
    def _responses_turn_owner(metadata: dict[str, Any] | None) -> tuple[str, ...] | None:
        if not isinstance(metadata, dict):
            return None
        session = str(metadata.get("session_id") or "").strip()
        thread = str(metadata.get("thread_id") or metadata.get("conversation_id") or "").strip()
        turn = str(metadata.get("run_id") or metadata.get("turn_id") or "").strip()
        source = str(metadata.get("query_source") or "user").strip()
        if not (session or thread or turn):
            return None
        return (session, thread, turn, source)

    def _remember_responses_turn_state(
        self, metadata: dict[str, Any] | None, headers: Any,
    ) -> None:
        owner = self._responses_turn_owner(metadata)
        if owner is None or headers is None:
            return
        value = responses_turn_state_from_headers(headers)
        if value:
            # Codex uses a per-turn OnceLock: later metadata/handshakes cannot
            # replace the sticky route selected by the first token.
            self._responses_turn_states.setdefault(owner, value)

    def _apply_responses_turn_state(
        self, metadata: dict[str, Any] | None, headers: dict[str, Any],
    ) -> None:
        owner = self._responses_turn_owner(metadata)
        if owner is None:
            return
        token = self._responses_turn_states.get(owner)
        if token:
            headers[TURN_STATE_HEADER] = token

    def _images_headers(self) -> dict[str, str]:
        headers = self._openai_transport_headers()
        headers.update(self._default_headers)
        return headers

    def _openai_transport_headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if self._settings.api_key:
            headers["Authorization"] = f"Bearer {self._settings.api_key}"
        return headers

    async def _prepare_http_request(
        self,
        payload: dict[str, Any],
        *,
        metadata: dict[str, Any] | None,
        base_headers: dict[str, str],
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        """Apply MiniCode request and header hooks to one provider request."""

        transformed_payload = await emit_provider_lifecycle_request(
            metadata,
            dict(payload),
        )
        request_payload = dict(transformed_payload)
        if (self._settings.wire_api == "responses" and "input" in request_payload
                and not self._settings.is_openai_provider()):
            request_payload["input"] = prepare_third_party_response_items(request_payload["input"])
        if "extra_body" in request_payload:
            raise ValueError(
                "MiniCode HTTP transport does not accept the OpenAI SDK extra_body wrapper"
            )
        extra_headers = request_payload.pop("extra_headers", None)
        headers: dict[str, Any] = dict(base_headers)
        if isinstance(extra_headers, dict):
            headers.update({str(key): value for key, value in extra_headers.items()})
        if isinstance(metadata, dict):
            for header_name, meta_keys in (
                ("traceparent", ("traceparent", "ws_request_header_traceparent")),
                ("tracestate", ("tracestate", "ws_request_header_tracestate")),
            ):
                if header_name not in headers:
                    for meta_key in meta_keys:
                        val = _valid_http_header_value(metadata.get(meta_key))
                        if val is not None:
                            headers[header_name] = val
                            break
        self._apply_responses_turn_state(metadata, headers)
        headers = await emit_provider_lifecycle_headers(metadata, headers)
        return _strip_openai_unsupported_fields(request_payload), headers

    async def _create_images_generation(
        self,
        payload: dict[str, Any],
        *,
        metadata: dict[str, Any] | None = None,
        wire_payload_sink: dict[str, Any] | None = None,
    ) -> Any:
        """Execute one Images API request through the real provider boundary."""

        sent_payload, headers = await self._prepare_http_request(
            payload,
            metadata=metadata,
            base_headers=self._images_headers(),
        )
        if wire_payload_sink is not None:
            wire_payload_sink.clear()
            wire_payload_sink.update(sent_payload)
        if self._http_client is None:
            raise RuntimeError("OpenAI HTTP client is not initialized")
        async with _openai_http_stream(
            self._http_client,
            "POST",
            self._images_url("generations"),
            headers=headers,
            json_payload=sent_payload,
        ) as response:
            await emit_provider_lifecycle_response(
                metadata,
                int(getattr(response, "status_code", 200) or 200),
                getattr(response, "headers", {}),
            )
            await self._responses_http_raise_for_status(response)
            await response.aread()
            return _json_to_namespace(response.json())

    async def _generate_images_response(
        self,
        prompt: str,
        *,
        size: str | None = None,
        quality: str | None = None,
        background: str | None = None,
        gif: dict[str, Any] | None = None,
        input_images: list[tuple[str, bytes, str]] | None = None,
        metadata: dict[str, Any] | None = None,
        wire_payload_sink: dict[str, Any] | None = None,
    ) -> Any:
        """Capture one Images reply before image validation or remote download."""

        clean_prompt = str(prompt or "").strip()
        if not clean_prompt:
            raise ValueError("Image prompt is required")
        image_model = str(
            getattr(self._settings, "image_model", "") or self._settings.model or ""
        ).strip()
        if not image_model:
            raise ValueError("Image model is required")
        payload: dict[str, Any] = {
            "model": image_model,
            "prompt": clean_prompt,
            "n": 1,
            "size": str(
                size
                or getattr(self._settings, "image_size", "1024x1024")
                or "1024x1024"
            ),
            "response_format": "b64_json",
        }
        requested_quality = str(
            quality
            if quality is not None
            else getattr(self._settings, "image_quality", "") or ""
        ).strip()
        if requested_quality:
            payload["quality"] = requested_quality
        if background:
            payload["background"] = background
        if gif is not None:
            payload["output_format"] = "gif"
            if isinstance(gif, dict):
                if gif.get("frame_count") is not None:
                    payload["frame_count"] = int(gif["frame_count"])
                if gif.get("frame_duration_ms") is not None:
                    payload["frame_duration_ms"] = int(gif["frame_duration_ms"])
        if input_images:
            payload.pop("response_format")
            sent_payload, headers = await self._prepare_http_request(
                payload, metadata=metadata, base_headers=self._images_headers(),
            )
            if wire_payload_sink is not None:
                wire_payload_sink.clear()
                wire_payload_sink.update(sent_payload)
                wire_payload_sink["input_images"] = [{"filename": name, "media_type": media_type}
                    for name, _content, media_type in input_images]
            headers = {key: value for key, value in headers.items() if key.lower() != "content-type"}
            files = [("image[]", (name, content, media_type)) for name, content, media_type in input_images]
            data = {key: str(value) for key, value in sent_payload.items()}
            async with self._http_client.stream(
                "POST", self._images_url("edits"),
                headers=headers, data=data, files=files, timeout=None,
            ) as response:
                await emit_provider_lifecycle_response(metadata, response.status_code, response.headers)
                await self._responses_http_raise_for_status(response)
                await response.aread()
                return _json_to_namespace(response.json())
        try:
            return await self._create_images_generation(
                payload, metadata=metadata, wire_payload_sink=wire_payload_sink,
            )
        except Exception as exc:
            status_code = _error_status_code(exc)
            error_text = _error_text(exc)
            if not (status_code in {400, 422} and "response_format" in error_text and "response_format" in payload):
                raise
            payload.pop("response_format", None)
            return await self._create_images_generation(
                payload, metadata=metadata, wire_payload_sink=wire_payload_sink,
            )

    async def generate_images(
        self, prompt: str, *, size: str | None = None, quality: str | None = None,
        input_images: list[tuple[str, bytes, str]] | None = None,
        background: str | None = None,
        gif: dict[str, Any] | None = None,
        metadata: dict[str, Any] | None = None,
        wire_payload_sink: dict[str, Any] | None = None,
        response_meta_sink: dict[str, Any] | None = None,
        turn_context: LLMTurnContext | None = None,
    ) -> list[tuple[str, str]]:
        """Generate images and account for this auxiliary request's actual usage."""
        sent_payload = wire_payload_sink if wire_payload_sink is not None else {}
        provider = str(self._settings.provider or "openai")
        image_model = str(self._settings.image_model or self._settings.model)

        async def complete(_messages: list[LLMMessage], *, context: LLMSideCallContext) -> list[tuple[str, str]]:
            self.annotate_side_call(context, provider=provider, model_id=image_model)
            response = await self._generate_images_response(
                prompt, size=size, quality=quality, input_images=input_images, background=background,
                gif=gif,
                metadata={**(metadata or {}), **context.request_metadata()},
                wire_payload_sink=sent_payload,
            )
            if response_meta_sink is not None:
                response_meta_sink.clear()
                resp_bg = _get_attr_or_item(response, "background", None)
                if isinstance(resp_bg, str) and resp_bg.strip():
                    response_meta_sink["background"] = resp_bg.strip().lower()
                raw_data = _get_attr_or_item(response, "data", None)
                first_item = raw_data[0] if isinstance(raw_data, list) and raw_data else raw_data
                if first_item is not None:
                    rev_prompt = _get_attr_or_item(first_item, "revised_prompt", None)
                    if isinstance(rev_prompt, str) and rev_prompt.strip():
                        response_meta_sink["revised_prompt"] = rev_prompt.strip()
                    gen_id = _get_attr_or_item(first_item, "generation_id", None)
                    if isinstance(gen_id, str) and gen_id.strip():
                        response_meta_sink["generation_id"] = gen_id.strip()
            model_id = str(sent_payload.get("model") or image_model)
            self.record_non_stream_usage(
                _get_attr_or_item(response, "usage", None), provider=provider, model_id=model_id,
                input_includes_cache_read=True, context=context,
                model_cost=getattr(self, "_request_model_costs", {}).get(model_id),
            )
            return await _extract_images_api_images(response, proxy_mode=self._settings.proxy_mode, network_policy=self._application_network)

        return await self._run_auxiliary_call(
            [], options=SideQueryOptions(
                operation="image_generation", max_retries=0,
                attempt_timeout_seconds=0, enable_prompt_cache=False,
            ), turn_context=turn_context, complete=complete,
        )

    async def _stream_images_api(
        self,
        messages: list[LLMMessage],
        *,
        metadata: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """Project a dedicated GPT Image request as one conversational turn."""

        prompt = _image_prompt_from_messages(messages)
        if not prompt:
            yield StreamEvent(
                type=StreamEventType.ERROR,
                content="图像生成失败：没有可用的用户图像描述。",
                raw={
                    "provider": "openai_images",
                    "provider_error_type": "invalid_request",
                    "error_type": "api",
                    "failure_kind": "configuration_error",
                    "retryable": False,
                },
            )
            return

        activity_id = f"image-generation-{uuid4().hex[:16]}"
        yield StreamEvent(
            type=StreamEventType.TEXT_CHUNK,
            content="好的，我来生成这张图片。\n\n",
            phase="final_answer",
        )
        yield StreamEvent(
            type=StreamEventType.PROVIDER_ACTIVITY,
            provider_activity=ProviderActivityEvent(
                id=activity_id,
                kind="image_generation",
                name="图像生成",
                status="running",
                message="正在生成图像",
                detail="Images API 请求已提交",
            ),
        )

        sent_payload: dict[str, Any] = {}
        usage: UsageInfo | None = None
        reported_usage: Any = None
        reported_model = ""
        try:
            response = await self._generate_images_response(
                prompt,
                metadata=metadata,
                wire_payload_sink=sent_payload,
            )
            reported_usage = _get_attr_or_item(response, "usage", None)
            reported_model = str(sent_payload["model"])
            if reported_usage is not None:
                usage = usage_info_from_openai(reported_usage)
                yield StreamEvent(
                    type=StreamEventType.USAGE, usage=usage,
                    raw={"provider": "openai_images", "model": reported_model,
                         "usage": _raw_usage_metadata(reported_usage)},
                )
            images = await _extract_images_api_images(response, proxy_mode=self._settings.proxy_mode, network_policy=self._application_network)
        except LifecycleStaleError:
            raise
        except Exception as exc:
            content = _adapter_error_content("图像生成失败", exc)
            raw = _adapter_error_raw(exc, "openai_images")
            try:
                status_code = int(raw.get("status_code") or 0)
            except (TypeError, ValueError):
                status_code = 0
            retryable = raw.get("provider_error_type") in {
                "rate_limit",
                "server_error",
                "timeout",
                "connection",
            } or status_code in {408, 409, 425, 429, 500, 502, 503, 504}
            raw.update(
                {
                    "failure_kind": (
                        "provider_unavailable"
                        if status_code >= 500
                        else "rate_limited"
                        if status_code == 429
                        else "authentication_failed"
                        if status_code in {401, 403}
                        else "model_not_found"
                        if status_code == 404
                        else "image_generation_failed"
                    ),
                    "retryable": bool(retryable),
                    "request_params": {
                        key: value
                        for key, value in sent_payload.items()
                        if key in {"model", "n", "size", "quality", "response_format"}
                    },
                }
            )
            yield StreamEvent(
                type=StreamEventType.PROVIDER_ACTIVITY,
                provider_activity=ProviderActivityEvent(
                    id=activity_id,
                    kind="image_generation",
                    name="图像生成",
                    status="failed",
                    message="图像生成失败",
                    detail=content,
                ),
            )
            yield StreamEvent(
                type=StreamEventType.ERROR,
                content=content,
                raw=raw,
            )
            return

        for image_data, media_type in images:
            yield StreamEvent(
                type=StreamEventType.IMAGE_CHUNK,
                image_data=image_data,
                image_media_type=media_type,
            )
        yield StreamEvent(
            type=StreamEventType.PROVIDER_ACTIVITY,
            provider_activity=ProviderActivityEvent(
                id=activity_id,
                kind="image_generation",
                name="图像生成",
                status="completed",
                message="图像生成完成",
                detail=f"已生成 {len(images)} 张图片",
                count=len(images),
            ),
        )
        yield StreamEvent(
            type=StreamEventType.DONE,
            usage=usage,
            finish_reason="stop",
            raw={
                "provider": "openai_images",
                "model": reported_model or str(
                    getattr(self._settings, "image_model", "") or self._settings.model
                ),
                "finish_reason": "stop",
                "usage": _raw_usage_metadata(reported_usage),
                "request_summary": {
                    "request_param_keys": sorted(sent_payload),
                    "request_params": {
                        key: value
                        for key, value in sent_payload.items()
                        if key in {"model", "n", "size", "quality", "response_format"}
                    },
                },
            },
        )

    async def _responses_http_raise_for_status(self, response: httpx.Response) -> None:
        if response.status_code < 400:
            return
        await response.aread()
        from backend.llm.response_debug_context import extract_response_debug_context_from_headers

        debug_ctx = extract_response_debug_context_from_headers(getattr(response, "headers", None))
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            if not debug_ctx.is_empty():
                setattr(exc, "response_debug_context", debug_ctx)
                if debug_ctx.request_id and not getattr(exc, "request_id", None):
                    setattr(exc, "request_id", debug_ctx.request_id)
            raise

    async def _create_responses_http(
        self,
        payload: dict[str, Any],
        *,
        metadata: dict[str, Any] | None = None,
        wire_payload_sink: dict[str, Any] | None = None,
    ) -> Any:
        if self._http_client is None:
            raise RuntimeError("Responses HTTP client is not initialized")
        sent_payload, headers = await self._prepare_http_request(
            payload,
            metadata=metadata,
            base_headers=self._responses_headers(),
        )
        if wire_payload_sink is not None:
            wire_payload_sink.clear()
            wire_payload_sink.update(sent_payload)
        async with _openai_http_stream(
            self._http_client,
            "POST",
            self._responses_url(),
            headers=headers,
            json_payload=sent_payload,
            request_auth=self._provider_request_auth,
        ) as response:
            self._remember_responses_turn_state(metadata, getattr(response, "headers", None))
            await emit_provider_lifecycle_response(
                metadata,
                int(getattr(response, "status_code", 200) or 200),
                getattr(response, "headers", {}),
            )
            await self._responses_http_raise_for_status(response)
            await response.aread()
            data = response.json()
        return _json_to_namespace(data)

    def _should_compress_request(self, request_url: str) -> bool:
        if not bool(getattr(self._settings, "enable_request_compression", False)):
            return False
        if str(getattr(self._settings, "provider", "") or "").strip().lower() != "openai":
            return False
        if getattr(self._settings, "aws", None) is not None:
            return False
        return _is_codex_backend_url(request_url)

    async def _emit_responses_http_stream_events(
        self,
        payload: dict[str, Any],
        *,
        metadata: dict[str, Any] | None = None,
        wire_payload_sink: dict[str, Any] | None = None,
        prepared: tuple[dict[str, Any], dict[str, Any]] | None = None,
        update_turn_state: bool = True,
        request_url: str | None = None,
    ) -> AsyncIterator[Any]:
        if self._http_client is None:
            raise RuntimeError("Responses HTTP client is not initialized")

        sent_payload, headers = prepared or await self._prepare_http_request(
            payload,
            metadata=metadata,
            base_headers=self._responses_headers(),
        )
        if wire_payload_sink is not None:
            wire_payload_sink.clear()
            wire_payload_sink.update(sent_payload)
        target_url = request_url if request_url is not None else self._responses_url()
        async with _openai_http_stream(
            self._http_client,
            "POST",
            target_url,
            headers=_responses_sse_headers(headers),
            json_payload=sent_payload,
            compress_zstd=self._should_compress_request(target_url),
            request_auth=self._provider_request_auth,
        ) as response:
            if update_turn_state:
                self._remember_responses_turn_state(metadata, getattr(response, "headers", None))
            await emit_provider_lifecycle_response(
                metadata,
                response.status_code,
                getattr(response, "headers", {}),
            )
            await self._responses_http_raise_for_status(response)

            # codex-api/sse/responses.rs publishes every header family before
            # consuming the SSE body, including the empty default Codex bucket.
            for snapshot in parse_all_rate_limits(getattr(response, "headers", {})):
                yield StreamEvent(type=StreamEventType.RATE_LIMITS, rate_limits=snapshot)
            if "x-reasoning-included" in getattr(response, "headers", {}):
                yield StreamEvent(type=StreamEventType.SERVER_REASONING_INCLUDED, includes_reasoning=True)

            malformed_budget = SSEMalformedBudget()
            active_response_id = ""
            response_completed = False
            try:
                async for raw_payload in iter_sse_data(response):
                    line = raw_payload.strip()
                    if not line or line == "[DONE]":
                        if line == "[DONE]":
                            break
                        yield _RESPONSES_TRANSPORT_ACTIVITY
                        continue
                    try:
                        parsed = json.loads(line)
                        event = _json_to_namespace(parsed)
                    except json.JSONDecodeError:
                        malformed_budget.reject(line)
                        logger.debug(
                            "Ignoring malformed responses stream event (%d chars)",
                            len(line),
                        )
                        yield _RESPONSES_TRANSPORT_ACTIVITY
                        continue
                    malformed_budget.accept()
                    ev_type = str(parsed.get("type") or "") if isinstance(parsed, dict) else ""
                    if ev_type in {"response.created", "response.in_progress"} and isinstance(parsed.get("response"), dict):
                        rid = parsed["response"].get("id")
                        if isinstance(rid, str) and rid.strip():
                            active_response_id = rid.strip()
                    elif ev_type in {"response.completed", "response.failed", "response.incomplete"}:
                        response_completed = True
                    if update_turn_state and getattr(event, "type", "") == "response.metadata":
                        self._remember_responses_turn_state(metadata, getattr(event, "headers", None))
                    yield event
            except asyncio.CancelledError:
                if (
                    not response_completed
                    and active_response_id
                    and self._interrupt_on_cancel_enabled(metadata)
                ):
                    try:
                        await asyncio.shield(
                            self._cancel_responses_http_in_flight(
                                active_response_id,
                                headers=headers,
                                target_url=target_url,
                                timeout_seconds=1.0,
                            )
                        )
                    except BaseException:
                        pass
                raise

    async def guardian_classification_events(
        self, request: dict[str, Any], *, headers: dict[str, str],
        metadata: dict[str, Any] | None = None, cancel_event: asyncio.Event | None = None,
        stream_idle_timeout: float | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        """Send the Source classifier's tool-less request through its real transport.

        The classifier owns model, instructions, native evidence and retry policy.
        This boundary retains the original SSE delta strings for its first-token
        decision instead of collecting or normalizing the parent answer stream.
        """
        effective_idle_timeout = (
            float(stream_idle_timeout)
            if stream_idle_timeout is not None
            else self._stream_idle_timeout_seconds
        )
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError
        sent, request_headers = await self._prepare_http_request(request, metadata=metadata,
            base_headers={**self._responses_headers(), **headers})
        manager = _openai_http_stream(self._http_client, "POST", self._responses_url(),
            headers=_responses_sse_headers(request_headers), json_payload=sent)
        try:
            try:
                response = await asyncio.wait_for(manager.__aenter__(), effective_idle_timeout)
                await emit_provider_lifecycle_response(metadata, response.status_code, response.headers)
                await self._responses_http_raise_for_status(response)
                events = iter_sse_data(response)
                async with aclosing(events):
                    while True:
                        if cancel_event is not None and cancel_event.is_set():
                            raise asyncio.CancelledError
                        try:
                            payload = await asyncio.wait_for(anext(events), effective_idle_timeout)
                        except StopAsyncIteration:
                            return
                        if payload == "[DONE]":
                            return
                        yield json.loads(payload)
            finally:
                await manager.__aexit__(None, None, None)
        except TimeoutError as error:
            raise httpx.ReadTimeout("Luna Responses stream idle deadline elapsed") from error

    async def guardian_classification_connection_setup(
        self, *, headers: dict[str, str], metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Resolve the classifier's concrete endpoint and handshake credentials."""
        request_headers = await emit_provider_lifecycle_headers(metadata, {**self._responses_headers(), **headers})
        url = urlparse(self._responses_url())
        return {
            "url": url._replace(scheme="wss" if url.scheme == "https" else "ws").geturl(),
            "headers": request_headers,
            "proxy": _proxy_url_for_base_url(self._responses_url(), self._settings.proxy_mode) or None,
        }

    async def guardian_classification_websocket_events(
        self, request: dict[str, Any], *, socket: Any, headers: dict[str, str],
        metadata: dict[str, Any] | None = None, cancel_event: asyncio.Event | None = None,
        stream_idle_timeout: float | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        """Send a full Source Snapshot request on its leased classifier socket.

        No parent replay baseline, turn-state token or previous_response_id is
        introduced. The sampler owns the lease until the raw response completes.
        """
        effective_idle_timeout = (
            float(stream_idle_timeout)
            if stream_idle_timeout is not None
            else self._stream_idle_timeout_seconds
        )
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError
        sent, _ = await self._prepare_http_request(request, metadata=metadata, base_headers=headers)
        try:
            await socket.send(json.dumps({**sent, "type": "response.create"}, ensure_ascii=False, separators=(",", ":")))
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    raise asyncio.CancelledError
                raw = await asyncio.wait_for(socket.recv(), effective_idle_timeout)
                event = json.loads(raw)
                if not isinstance(event, dict):
                    raise ValueError("provider_error_type=protocol: Responses WebSocket event must be an object")
                yield event
                if event.get("type") in {"response.completed", "response.incomplete", "response.failed", "error", "response.error"}:
                    return
        except ConnectionClosed as error:
            code = error.rcvd.code if error.rcvd is not None else 1006
            raise httpx.ReadError(f"Luna Responses WebSocket connection closed before completion (WebSocket code {code})") from error
        except TimeoutError as error:
            raise httpx.ReadTimeout("Luna Responses stream idle deadline elapsed") from error

    # ══════════════════════════════════════════════════════════════
    #  Responses API 实现（wire_api="responses"）
    # ══════════════════════════════════════════════════════════════

    async def _emit_responses_websocket_events(
        self, payload: dict[str, Any], *, request: ResponsesWebSocketRequest,
        metadata: dict[str, Any] | None, wire_payload_sink: dict[str, Any] | None,
        warmup: bool = False,
        base_headers: dict[str, str] | None = None,
        request_url: str | None = None,
        proxy_mode: str | None = None,
    ) -> AsyncIterator[Any]:
        base_headers = self._responses_headers() if base_headers is None else dict(base_headers)
        target_url = request_url if request_url is not None else self._responses_url()
        proxy_mode = self._settings.proxy_mode if proxy_mode is None else proxy_mode
        if not request.pool.http_only:
            base_headers.setdefault("OpenAI-Beta", WEBSOCKET_BETA)
        sent_payload, headers = await self._prepare_http_request(
            payload, metadata=metadata, base_headers=base_headers,
        )
        if warmup:
            sent_payload["generate"] = False
        url = urlparse(target_url)
        ws_url = url._replace(scheme="wss" if url.scheme == "https" else "ws").geturl()
        async def handshake(status: int, response_headers: dict[str, str]) -> None:
            nonlocal server_reasoning_included
            reasoning_headers = (request.connection.socket.response.headers
                if request.info.get("connection_reused") and request.connection is not None else response_headers)
            server_reasoning_included = any(name.lower() == "x-reasoning-included" for name in reasoning_headers)
            self._remember_responses_turn_state(metadata, response_headers)
            await emit_provider_lifecycle_response(metadata, status, response_headers)
        server_reasoning_included = False
        if not request.pool.http_only:
            interrupt_on_cancel = self._ws_interrupt_on_cancel_enabled(metadata)
            websocket_payload = sent_payload
            steer_wake = None
            if self._use_responses_lite(str(sent_payload.get("model") or self._settings.model)):
                from backend.llm.responses_lite import websocket_responses_lite_payload
                websocket_payload = websocket_responses_lite_payload(sent_payload)
                if not warmup and metadata is not None:
                    steer_wake = metadata.get("_responses_steer_wake")
            events = request.events(
                websocket_payload, url=ws_url, headers=headers,
                proxy=None,
                proxy_resolver=lambda destination: _proxy_url_for_base_url(
                    destination.replace("wss://", "https://", 1).replace("ws://", "http://", 1), proxy_mode) or None,
                wire_payload_sink=wire_payload_sink, on_handshake=handshake,
                open_timeout=self._websocket_connect_timeout_seconds,
                interrupt_on_cancel=interrupt_on_cancel,
                steer_wake=steer_wake,
            )
            response_completed = False
            try:
                async for event in events:
                    if server_reasoning_included:
                        yield StreamEvent(type=StreamEventType.SERVER_REASONING_INCLUDED, includes_reasoning=True)
                        server_reasoning_included = False
                    ev_type = str(event.get("type") or "")
                    if ev_type == "codex.rate_limits":
                        snapshot = parse_rate_limit_event(event)
                        if snapshot is not None:
                            yield StreamEvent(type=StreamEventType.RATE_LIMITS, rate_limits=snapshot)
                        continue
                    if ev_type == "response.metadata":
                        self._remember_responses_turn_state(metadata, event.get("headers"))
                    elif ev_type in {"response.completed", "response.failed", "response.incomplete"}:
                        response_completed = True
                    yield _json_to_namespace(event)
                return
            except asyncio.CancelledError:
                if not response_completed:
                    if interrupt_on_cancel:
                        try:
                            await asyncio.shield(request.interrupt(ack_timeout=1.0))
                        except BaseException:
                            pass
                    else:
                        # Feature::InterruptOnCancel is disabled: suppress implicit
                        # transport-level response.interrupt during iterator teardown.
                        request.active_response_id = None
                raise
            except InvalidStatus as exc:
                status = exc.response.status_code
                await handshake(status, dict(exc.response.headers))
                if status not in {200, 404, 405, 426, 501}:
                    response = httpx.Response(
                        status, headers=dict(exc.response.headers), content=bytes(exc.response.body),
                        request=httpx.Request("GET", target_url),
                    )
                    response.raise_for_status()
                    raise
                # No response.create was sent: switching to HTTP cannot
                # repeat model generation or a committed tool operation.
                request.pool.session.unavailable_status = status
            finally:
                await _close_async_iterator(events)
        if warmup:
            return
        if headers.get("OpenAI-Beta") == WEBSOCKET_BETA:
            headers = {key: value for key, value in headers.items() if key != "OpenAI-Beta"}
        request.info.update({
            "mode": "http", "fallback_status": request.pool.unavailable_status,
            "fallback_reason": "websocket_retries" if request.pool.fallback_to_http else "handshake",
            "input_items_logical_len": len(sent_payload.get("input", [])),
            "input_items_sent_len": len(sent_payload.get("input", [])),
        })
        stream = self._emit_responses_http_stream_events(
            sent_payload, metadata=metadata, wire_payload_sink=wire_payload_sink,
            prepared=(sent_payload, headers), request_url=target_url,
        )
        try:
            async for event in stream:
                yield event
        finally:
            await _close_async_iterator(stream)

    async def _acquire_responses_websocket(self, metadata, *, local_compaction=False):
        owner = self._responses_turn_owner(metadata)
        if owner is not None and not owner[1]:
            owner = None
        warmup_owner = (*owner[:3], "user") if local_compaction and owner else owner
        await self._consume_session_warmup(warmup_owner)
        return self._responses_websocket.request(owner, local_compaction=local_compaction)

    async def _stream_responses_api(
        self, messages: list[LLMMessage], tools: list[dict[str, Any]] | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        runtime_tool_names = {
            (namespace["name"], namespace["tool_name"]): tool["function"]["name"]
            for tool in tools or ()
            if (namespace := tool.get("_minicode_namespace")) is not None
        }

        def runtime_call(call):
            key = (call.native_namespace or "functions", call.native_name)
            name = runtime_tool_names.get(key, call.name)
            return replace(call, name=name) if name != call.name else call

        request = None
        compact_items = None
        if self._settings.responses_websocket:
            routing = metadata or {}
            source = routing.get("_source_responses_metadata") or {}
            if (capture_response_items.get() and routing.get("query_source") == "compact"
                    and not routing.get("internal_session_source") and source.get("request_kind") == "compaction"
                    and source.get("thread_id") and source["thread_id"] == routing.get("thread_id")
                    and source.get("session_id") == routing.get("session_id")):
                compact_items = []
            request = await self._acquire_responses_websocket(metadata, local_compaction=compact_items is not None)
        stream = self._stream_responses_events(messages, tools, metadata=metadata, websocket_request=request)
        try:
            async for event in stream:
                if event.tool_call_start is not None:
                    event = replace(event, tool_call_start=runtime_call(event.tool_call_start))
                if event.tool_calls:
                    event = replace(event, tool_calls=[runtime_call(call) for call in event.tool_calls])
                if request is not None:
                    if compact_items is not None:
                        compact_items.extend(event.provider_items)
                    if event.type == StreamEventType.DONE:
                        request.accepted = bool(request.info.get("response_items_complete")) and (
                            event.finish_reason == "completed" or (request.drain_sent and event.finish_reason == "interrupted")
                        )
                        if compact_items is not None:
                            request.accepted = request.matches_completed_items(compact_items)
                        # Compaction and sampling return raw output items before
                        # ordinary completion diagnostics are assembled.
                        summary = event.raw.setdefault("request_summary", {})
                        summary["transport"] = dict(request.info)
                        for key in ("input_items_logical_len", "input_items_sent_len"):
                            if key in request.info:
                                summary[key] = request.info[key]
                    elif event.type == StreamEventType.ERROR:
                        event.raw.setdefault("request_summary", {})["transport"] = dict(request.info)
                yield event
        finally:
            try:
                await _close_async_iterator(stream)
            finally:
                if request is not None:
                    await request.aclose()

    def _responses_request_payload(self, messages, tools, metadata):
        # 构建 instructions + input（Responses API 消息格式）
        instructions, input_messages = _split_responses_instructions(messages)
        api_input = self._build_responses_input(input_messages)

        model = self._settings.model
        uses_sequential_cutoff_summaries = (
            self._settings.provider == "openai"
            and metadata is not None
            and bool(metadata.get("_concurrent_reasoning_summaries"))
        )
        request_metadata = sanitize_llm_request_metadata(metadata)
        if metadata is not None:
            for _trace_key in ("traceparent", "tracestate", "ws_request_header_traceparent", "ws_request_header_tracestate"):
                _trace_val = str(metadata.get(_trace_key) or "").strip()
                if _trace_val and _trace_key not in request_metadata:
                    request_metadata[_trace_key] = _trace_val
        if metadata is not None and "_source_responses_metadata" in metadata:
            request_metadata["_source_responses_metadata"] = metadata["_source_responses_metadata"]
        internal_source = metadata.get("internal_session_source") if metadata is not None else None
        if internal_source is not None:
            request_metadata["x-openai-subagent"] = internal_source
        client_metadata = _responses_client_metadata(request_metadata,
            configured=self._settings.responses_api_metadata,
            include_internal=_responses_include_internal_metadata(self._settings, self._responses_url()))
        prompt_cache_key = self._model_prompt_cache_key(_responses_prompt_cache_key(client_metadata), model=model)

        # 添加工具定义
        has_response_tools = False
        responses_tools: list[dict[str, Any]] = []
        if tools:
            responses_tools = self._responses_tools(tools)
            has_response_tools = bool(responses_tools)
        hosted_web = metadata.get("_source_hosted_web_search_tool") if metadata is not None else None
        if isinstance(hosted_web, dict):
            responses_tools.append(dict(hosted_web))
            has_response_tools = True
        custom_fields = {
            tool["function"]["name"]: tool["_minicode_freeform"]["input_field"]
            for tool in (tools or [])
            if self._settings.supports_custom_tools and "_minicode_freeform" in tool
        }
        prompt_cache_retention = _prompt_cache_retention_request(self._settings)
        configured_max_output = _clamped_responses_max_output_tokens(
            value=self._settings.max_tokens,
            context_window=self._settings.context_window,
            messages=messages,
            tools=responses_tools,
        )
        explicitly_off = self._reasoning_explicitly_off(model=model)
        reasoning_request = (
            _responses_disabled_reasoning_request(self._settings, model=model)
            if explicitly_off
            else _responses_reasoning_request(
                self._settings,
                model=model,
                has_tools=has_response_tools,
            )
        )
        include_request = _responses_include_request(
            self._settings,
            has_tools=has_response_tools,
            reasoning_request=reasoning_request,
        )

        kwargs: dict[str, Any] = {
            "model": model,
            "input": api_input,
            "stream": True,
            "store": False,
        }
        if instructions:
            kwargs["instructions"] = instructions
        if client_metadata:
            kwargs["client_metadata"] = client_metadata
        if prompt_cache_key:
            kwargs["prompt_cache_key"] = prompt_cache_key
        identity_headers = _responses_identity_headers(client_metadata)
        if internal_source == "memory_consolidation":
            identity_headers["x-openai-memgen-request"] = "true"
        if identity_headers:
            kwargs["extra_headers"] = identity_headers
        if prompt_cache_retention:
            kwargs["prompt_cache_retention"] = prompt_cache_retention
        # compact.rs uses Prompt::default(). Ordinary sampling and remote
        # V2 set their own parallel flag even with an empty tool projection.
        source = request_metadata.get("_source_responses_metadata") or {}
        local_compaction = (
            (metadata or {}).get("query_source") == "compact"
            and source.get("request_kind") == "compaction"
            and (source.get("compaction") or {}).get("implementation") != "responses_compaction_v2"
        )
        kwargs["tools"] = responses_tools
        kwargs["tool_choice"] = "auto"
        kwargs["parallel_tool_calls"] = not local_compaction and self.capabilities.parallel_tool_calls is not False
        if configured_max_output is not None:
            kwargs["max_output_tokens"] = configured_max_output

        # Ask every Responses-compatible gateway for provider-visible reasoning
        # summaries. Unsupported gateways are retried without these optional
        # fields by _create_responses_request.
        if reasoning_request:
            kwargs["reasoning"] = reasoning_request
        if include_request:
            kwargs["include"] = include_request
        self._apply_model_request_options(
            kwargs,
            model=model,
            responses=True,
            disable_reasoning=explicitly_off,
            allow_final_output_schema=(metadata or {}).get("query_source") != "compact",
        )
        self._apply_responses_request_prefix(kwargs, model=model)
        if (uses_sequential_cutoff_summaries
                and "reasoning" in kwargs and "summary" in kwargs["reasoning"]):
            kwargs["stream_options"] = {"reasoning_summary_delivery": "sequential_cutoff"}

        return kwargs, custom_fields, uses_sequential_cutoff_summaries

    async def _stream_responses_events(
        self,
        messages: list[LLMMessage],
        tools: list[dict[str, Any]] | None = None,
        metadata: dict[str, Any] | None = None,
        websocket_request: ResponsesWebSocketRequest | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """
        使用 Responses API 流式调用。

        Responses API 格式：
          input: list[dict] — 消息列表
          tools: list[dict] — 工具定义
          stream: bool — 流式
        """
        kwargs, custom_fields, uses_sequential_cutoff_summaries = self._responses_request_payload(messages, tools, metadata)
        # Keep routing metadata through the concrete transport even when no
        # lifecycle hook is installed. It owns turn-scoped sticky state as
        # well as extension callbacks.
        lifecycle_metadata = metadata if isinstance(metadata, dict) else None
        wire_request_payload: dict[str, Any] = {}

        def build_responses_request_summary(
            payload: dict[str, Any],
        ) -> dict[str, Any]:
            payload_input = payload.get("input")
            payload_tools = payload.get("tools")
            payload_metadata = payload.get("client_metadata")
            if not isinstance(payload_metadata, dict):
                payload_metadata = payload.get("metadata")
            input_list = payload_input if isinstance(payload_input, list) else []
            logical_instructions = str(payload.get("instructions") or "")
            if not logical_instructions:
                logical_instructions = _instruction_text_from_responses_input(
                    input_list
                )
            return _safe_request_summary(
                model=str(payload.get("model") or self._settings.model),
                wire_api="responses",
                instructions=logical_instructions,
                tools=payload_tools if isinstance(payload_tools, list) else [],
                request_metadata=(
                    payload_metadata if isinstance(payload_metadata, dict) else {}
                ),
                input_items=input_list,
                prompt_cache_key=str(payload.get("prompt_cache_key") or ""),
                request_params=payload,
            )

        async def create_responses_request(payload: dict[str, Any]):
            wire_request_payload.clear()
            wire_request_payload.update(payload)
            return await self._create_responses_request(
                payload,
                metadata=lifecycle_metadata,
                wire_payload_sink=wire_request_payload,
                **({"websocket_request": websocket_request} if websocket_request is not None else {}),
            )

        try:
            stream = await create_responses_request(kwargs)
        except LifecycleStaleError:
            raise
        except Exception as exc:
            logger.error("%s", _adapter_error_content("Responses API 调用失败", exc))
            yield StreamEvent(
                type=StreamEventType.ERROR,
                content=_adapter_error_content("LLM API 调用失败", exc),
                raw=_adapter_error_raw(exc, "openai_responses"),
            )
            return

        # 解析 Responses API 流式事件
        full_text = ""
        full_reasoning_summary = ""
        active_reasoning_item_id = ""
        pending_tool_calls: list[ToolCallEvent] = []
        # Codex normalize.rs pairs native search and function results independently.
        response_tool_items: dict[tuple[str, bool], dict[str, str]] = {}
        response_tool_delta_bytes: dict[int, int] = {}
        finalized_response_tool_shapes: dict[tuple[str, bool], tuple[str, str, str]] = {}
        response_tool_start_count = 0
        response_output_item_metadata: dict[str, dict[str, Any]] = {}
        response_message_phases: dict[str, str] = {}
        usage: UsageInfo | None = None
        provider_timeline: list[dict[str, Any]] = []
        raw_done: dict[str, Any] = {
            "provider": "openai_responses",
            "model": self._settings.model,
            "request_summary": {},
            "safety": _provider_trace_safety(),
            "provider_timeline": provider_timeline,
        }
        finish_reason = ""
        completed_response_provider_items: list[dict[str, Any]] = []
        completed_messages: dict[str, tuple[int, dict[str, Any]]] = {}

        closed_response_items: list[dict[str, Any]] = []

        def closed_items() -> list[dict[str, Any]]:
            # A stream failure has no terminal output array. Reconcile the
            # completed messages with the calls already admitted by the host.
            return _responses_provider_items_from_response(
                {"output": closed_response_items}, include_messages=True, completed_messages=completed_messages,
            )

        terminal_tool_calls: list[ToolCallEvent] = []
        completed_response_message_phase = ""
        completed_response_end_turn: bool | None = None
        response_id = ""
        saw_terminal_response_event = False
        response_text_by_item: dict[str, str] = {}
        response_reasoning_by_part: dict[str, str] = {}
        response_text_last_source: dict[str, str] = {}
        response_reasoning_last_source: dict[str, str] = {}
        terminal_response_text_keys: set[str] = set()
        terminal_response_reasoning_keys: set[str] = set()
        last_response_sequence_number: int | None = None
        seen_response_sequence_numbers: set[int] = set()
        provider_activity_fingerprints: dict[
            str,
            tuple[str, str, str, str, int | None],
        ] = {}

        def accept_provider_activity(
            activity: ProviderActivityEvent | None,
        ) -> bool:
            if activity is None:
                return False
            fingerprint = (
                activity.status,
                activity.message,
                activity.detail,
                activity.name,
                activity.count,
            )
            if provider_activity_fingerprints.get(activity.id) == fingerprint:
                return False
            provider_activity_fingerprints[activity.id] = fingerprint
            return True

        def finalize_response_function_call(
            value: Any,
            *,
            event_type: str,
        ) -> tuple[ToolCallEvent | None, StreamEvent | None]:
            item_id = str(
                _get_attr_or_item(value, "item_id", "")
                or _get_attr_or_item(value, "id", "")
                or ""
            ).strip()
            event_call_id = str(_get_attr_or_item(value, "call_id", "") or "").strip()
            is_search = _get_attr_or_item(value, "type", "") == "tool_search_call"
            if is_search and not event_call_id:
                event_call_id = item_id
            slot = (
                response_tool_items.get((event_call_id, is_search))
                or response_tool_items.get((item_id, is_search))
                or {}
            )
            call_id = str(slot.get("id") or event_call_id or "").strip()
            if not call_id:
                return None, _responses_tool_protocol_error(
                    "missing_function_call_id",
                    event_type=event_type,
                    item_id=item_id,
                )
            if event_call_id and slot.get("id") and event_call_id != slot["id"]:
                return None, _responses_tool_protocol_error(
                    "conflicting_function_call_done", event_type=event_type,
                    item_id=item_id, call_id=event_call_id,
                )
            name = "tool_search" if is_search else str(
                _get_attr_or_item(value, "name", "") or slot.get("name", "") or ""
            ).strip()
            if not name:
                return None, _responses_tool_protocol_error(
                    "missing_function_name",
                    event_type=event_type,
                    item_id=item_id,
                    call_id=call_id,
                )
            is_custom = (
                _get_attr_or_item(value, "type", "") == "custom_tool_call"
                or event_type.startswith("response.custom_tool_call_input.")
            )
            if is_custom and name not in custom_fields:
                return None, _responses_tool_protocol_error(
                    "unoffered_custom_tool", event_type=event_type, call_id=call_id,
                )
            arguments_value = _get_attr_or_item(value, "input" if is_custom else "arguments", None)
            if is_search:
                arguments_value = json.dumps(
                    _responses_detach_provider_json(arguments_value),
                    ensure_ascii=False,
                )
            if arguments_value is None or (not is_custom and arguments_value == ""):
                arguments_value = slot.get("arguments", "") if is_custom else slot.get("arguments") or "{}"
            if not isinstance(arguments_value, str):
                return None, _responses_tool_protocol_error(
                    "invalid_function_arguments",
                    event_type=event_type,
                    item_id=item_id,
                    call_id=call_id,
                )

            arguments_repaired = False
            if is_custom:
                arguments = {custom_fields[name]: arguments_value}
            else:
                try:
                    arguments = json.loads(arguments_value)
                except (json.JSONDecodeError, TypeError):
                    from backend.llm.json_repair import repair_tool_json

                    arguments = repair_tool_json(arguments_value)
                    arguments_repaired = True
            if not isinstance(arguments, dict):
                return None, _responses_tool_protocol_error(
                    "invalid_function_arguments",
                    event_type=event_type,
                    item_id=item_id,
                    call_id=call_id,
                )

            native_namespace = _get_attr_or_item(value, "namespace", "") or slot.get("namespace", "")
            encrypted_function_args = deepcopy(_get_attr_or_item(
                value, "encrypted_function_args", slot.get("encrypted_function_args")))
            runtime_name = f"{native_namespace}__{name}" if native_namespace and native_namespace != "functions" else name
            if event_type == "response.function_call_arguments.done" and native_namespace and name in {
                "spawn_agent", "send_message", "followup_task",
            }:
                # The completed native item owns its encrypted-argument marker.
                # Argument deltas alone cannot decide how an agent receives it.
                slot["arguments"] = arguments_value
                slot["encrypted_function_args"] = encrypted_function_args
                return None, None
            shape = (native_namespace or "functions", name, _json_fingerprint(arguments))
            keys = [(key, is_search) for key in (call_id, item_id) if key]
            existing_shapes = {
                finalized_response_tool_shapes[key]
                for key in keys
                if key in finalized_response_tool_shapes
            }
            if existing_shapes:
                if existing_shapes != {shape}:
                    return None, _responses_tool_protocol_error(
                        "conflicting_function_call_done",
                        event_type=event_type,
                        item_id=item_id,
                        call_id=call_id,
                    )
                raw_done.setdefault("duplicate_tool_done_events", []).append(
                    {
                        "event_type": event_type,
                        "item_id_hash": _short_sha256(item_id) if item_id else "",
                        "call_id_hash": _short_sha256(call_id),
                    }
                )
                return None, None

            for key in keys:
                finalized_response_tool_shapes[key] = shape
            slot.update(
                {
                    "id": call_id,
                    "item_id": item_id,
                    "name": name,
                    "namespace": native_namespace,
                    "arguments": arguments_value,
                    "encrypted_function_args": encrypted_function_args,
                }
            )
            response_tool_items[call_id, is_search] = slot
            if item_id:
                response_tool_items[item_id, is_search] = slot
            return (
                ToolCallEvent(
                    id=call_id,
                    name=runtime_name,
                    arguments=arguments,
                    arguments_repaired=arguments_repaired,
                    native_type="tool_search_call" if is_search else "",
                    native_namespace=native_namespace, native_name=name,
                    encrypted_function_args=encrypted_function_args,
                ),
                None,
            )

        def accept_response_sequence(event_type: str, event: Any) -> bool:
            nonlocal last_response_sequence_number
            sequence_number = _get_attr_or_item(event, "sequence_number", None)
            if not isinstance(sequence_number, int) or isinstance(
                sequence_number, bool
            ):
                return True
            if sequence_number in seen_response_sequence_numbers or (
                last_response_sequence_number is not None
                and sequence_number < last_response_sequence_number
            ):
                raw_done.setdefault("dropped_sequence_events", []).append(
                    {
                        "event_type": event_type,
                        "sequence_number": sequence_number,
                        "last_sequence_number": last_response_sequence_number,
                    }
                )
                return False
            if (
                last_response_sequence_number is not None
                and sequence_number > last_response_sequence_number + 1
            ):
                raw_done.setdefault("sequence_gaps", []).append(
                    {
                        "event_type": event_type,
                        "expected_sequence_number": (last_response_sequence_number + 1),
                        "received_sequence_number": sequence_number,
                    }
                )
            seen_response_sequence_numbers.add(sequence_number)
            last_response_sequence_number = sequence_number
            return True

        def merge_citations(citations: list[dict[str, Any]]) -> None:
            if not citations:
                return
            existing = raw_done.setdefault("citations", [])
            if not isinstance(existing, list):
                existing = []
                raw_done["citations"] = existing
            for citation in citations:
                if citation not in existing:
                    existing.append(citation)

        def append_response_text_delta(
            key: str,
            delta: Any,
            *,
            event_type: str,
        ) -> str:
            if not isinstance(delta, str) or not delta:
                return ""
            existing = response_text_by_item.get(key, "")
            if key in terminal_response_text_keys:
                raw_done.setdefault("late_text_events", []).append(
                    {
                        "event_type": event_type,
                        "item_key_hash": _short_sha256(key),
                        "chars": len(delta),
                    }
                )
                return ""
            missing = delta
            if existing and response_text_last_source.get(key) == "snapshot":
                if delta in existing:
                    missing = ""
                else:
                    max_overlap = min(len(existing), len(delta))
                    overlap = 0
                    for size in range(max_overlap, 0, -1):
                        if existing.endswith(delta[:size]):
                            overlap = size
                            break
                    missing = delta[overlap:]
                if missing != delta:
                    raw_done.setdefault("text_delta_overlaps", []).append(
                        {
                            "event_type": event_type,
                            "item_key_hash": _short_sha256(key),
                            "delta_chars": len(delta),
                            "appended_chars": len(missing),
                        }
                    )
            if missing:
                response_text_by_item[key] = existing + missing
                response_text_last_source[key] = "delta"
            return missing

        def reconcile_terminal_text(
            key: str,
            text: Any,
            *,
            event_type: str,
            terminal: bool,
        ) -> str:
            if not isinstance(text, str) or not text:
                return ""
            if key in terminal_response_text_keys and not terminal:
                raw_done.setdefault("late_text_events", []).append(
                    {
                        "event_type": event_type,
                        "item_key_hash": _short_sha256(key),
                        "chars": len(text),
                    }
                )
                return ""
            existing = response_text_by_item.get(key, "")
            if text == existing:
                response_text_last_source[key] = "snapshot"
                if terminal:
                    terminal_response_text_keys.add(key)
                return ""
            if text.startswith(existing):
                response_text_by_item[key] = text
                response_text_last_source[key] = "snapshot"
                if terminal:
                    terminal_response_text_keys.add(key)
                return text[len(existing) :]
            raw_done.setdefault("text_reconciliation_mismatches", []).append(
                {
                    "event_type": event_type,
                    "item_key_hash": _short_sha256(key),
                    "streamed_chars": len(existing),
                    "terminal_chars": len(text),
                }
            )
            response_text_last_source[key] = "snapshot"
            if terminal:
                terminal_response_text_keys.add(key)
            return ""

        def append_reasoning_summary_delta(
            value: Any,
            delta: Any,
            *,
            event_type: str,
        ) -> str:
            if not isinstance(delta, str) or not delta:
                return ""
            key = _responses_reasoning_key(value)
            existing = response_reasoning_by_part.get(key, "")
            if key in terminal_response_reasoning_keys:
                raw_done.setdefault("late_reasoning_events", []).append(
                    {
                        "event_type": event_type,
                        "part_key_hash": _short_sha256(key),
                        "chars": len(delta),
                    }
                )
                return ""
            missing = delta
            if existing and response_reasoning_last_source.get(key) == "snapshot":
                if delta in existing:
                    missing = ""
                else:
                    max_overlap = min(len(existing), len(delta))
                    overlap = 0
                    for size in range(max_overlap, 0, -1):
                        if existing.endswith(delta[:size]):
                            overlap = size
                            break
                    missing = delta[overlap:]
                if missing != delta:
                    raw_done.setdefault("reasoning_delta_overlaps", []).append(
                        {
                            "event_type": event_type,
                            "part_key_hash": _short_sha256(key),
                            "delta_chars": len(delta),
                            "appended_chars": len(missing),
                        }
                    )
            if missing:
                response_reasoning_by_part[key] = existing + missing
                response_reasoning_last_source[key] = "delta"
            return missing

        def reconcile_reasoning_summary(
            value: Any,
            text: Any,
            *,
            event_type: str,
            terminal: bool,
        ) -> str:
            if not isinstance(text, str) or not text:
                return ""
            key = _responses_reasoning_key(value)
            if key in terminal_response_reasoning_keys and not terminal:
                raw_done.setdefault("late_reasoning_events", []).append(
                    {
                        "event_type": event_type,
                        "part_key_hash": _short_sha256(key),
                        "chars": len(text),
                    }
                )
                return ""
            existing = response_reasoning_by_part.get(key, "")
            if text == existing:
                response_reasoning_last_source[key] = "snapshot"
                if terminal:
                    terminal_response_reasoning_keys.add(key)
                return ""
            if text.startswith(existing):
                response_reasoning_by_part[key] = text
                response_reasoning_last_source[key] = "snapshot"
                if terminal:
                    terminal_response_reasoning_keys.add(key)
                return text[len(existing) :]
            raw_done.setdefault("reasoning_reconciliation_mismatches", []).append(
                {
                    "scope": "reasoning_summary_done",
                    "event_type": event_type,
                    "part_key_hash": _short_sha256(key),
                    "streamed_chars": len(existing),
                    "terminal_chars": len(text),
                }
            )
            response_reasoning_last_source[key] = "snapshot"
            if terminal:
                terminal_response_reasoning_keys.add(key)
            return ""

        def terminal_response_text_events(
            response_obj: Any,
            *,
            recovered_from: str,
        ) -> list[StreamEvent]:
            segments: list[dict[str, Any]] = []
            output = _get_attr_or_item(response_obj, "output", []) or []
            if isinstance(output, list):
                for output_index, item in enumerate(output):
                    if str(_get_attr_or_item(item, "type", "") or "") != "message":
                        continue
                    item_id = str(_get_attr_or_item(item, "id", "") or "").strip()
                    phase = str(_get_attr_or_item(item, "phase", "") or "").strip()
                    content = _get_attr_or_item(item, "content", []) or []
                    if not isinstance(content, list):
                        continue
                    for content_index, part in enumerate(content):
                        part_type = str(_get_attr_or_item(part, "type", "") or "")
                        if part_type in {"output_text", "text"}:
                            text = _get_attr_or_item(part, "text", "")
                            content_kind = "text"
                        elif part_type == "refusal":
                            text = _get_attr_or_item(part, "refusal", "")
                            content_kind = "refusal"
                        else:
                            continue
                        merge_citations(_extract_url_citations(part))
                        if not isinstance(text, str) or not text:
                            continue
                        key = (
                            f"item:{item_id}:content:{content_index}"
                            if item_id
                            else f"output:{output_index}:content:{content_index}"
                        )
                        segments.append(
                            {
                                "key": key,
                                "text": text,
                                "phase": phase,
                                "item_id": item_id,
                                "content_index": content_index,
                                "content_kind": content_kind,
                            }
                        )
            if not segments:
                direct_text = _get_attr_or_item(response_obj, "output_text", "")
                if isinstance(direct_text, str) and direct_text:
                    segments.append(
                        {
                            "key": "response:output_text",
                            "text": direct_text,
                            "phase": _responses_message_phase_from_response(
                                response_obj
                            ),
                            "item_id": "",
                            "content_index": None,
                            "content_kind": "text",
                        }
                    )

            if not segments:
                return []

            terminal_text = "".join(str(segment["text"]) for segment in segments)
            for segment in segments:
                # The terminal response gives us the authoritative item identity.
                # Record it even when all text was already streamed under an
                # anonymous output key so later reconciliation does not treat the
                # same content as a new item.
                response_text_by_item[str(segment["key"])] = str(segment["text"])

            if terminal_text == full_text:
                return []
            if full_text and not terminal_text.startswith(full_text):
                # Do not append conflicting terminal text. A provider may assign
                # item IDs only at response.completed, so per-item comparison can
                # falsely duplicate an otherwise identical aggregate. Keep the
                # diagnostic content-free and fail closed on projection.
                raw_done.setdefault("text_reconciliation_mismatches", []).append(
                    {
                        "scope": recovered_from,
                        "streamed_chars": len(full_text),
                        "terminal_chars": len(terminal_text),
                        "terminal_segments": len(segments),
                    }
                )
                return []

            recovered: list[StreamEvent] = []
            consumed_chars = len(full_text)
            terminal_offset = 0
            last_index_by_item: dict[str, int] = {}
            for seg_index, segment in enumerate(segments):
                seg_item_id = str(segment["item_id"] or "")
                if seg_item_id:
                    last_index_by_item[seg_item_id] = seg_index
            for seg_index, segment in enumerate(segments):
                text = str(segment["text"])
                segment_end = terminal_offset + len(text)
                if consumed_chars >= segment_end:
                    terminal_offset = segment_end
                    continue
                missing = text[max(0, consumed_chars - terminal_offset) :]
                terminal_offset = segment_end
                if not missing:
                    continue
                phase = str(segment["phase"] or "")
                seg_item_id = str(segment["item_id"] or "")
                raw_text = _raw_text_delta_metadata(
                    "openai_responses",
                    message_phase=phase,
                )
                raw_text["recovered_from"] = recovered_from
                content_kind = str(segment["content_kind"] or "text")
                if content_kind == "refusal":
                    raw_text["provider_refusal"] = True
                recovered.append(
                    StreamEvent(
                        type=StreamEventType.TEXT_CHUNK,
                        content=missing,
                        raw=raw_text,
                        phase=phase,
                        item_id=seg_item_id,
                        content_index=(
                            segment["content_index"]
                            if isinstance(segment["content_index"], int)
                            else None
                        ),
                        content_kind=content_kind,
                    )
                )
                if (
                    len(last_index_by_item) > 1
                    and seg_item_id
                    and last_index_by_item.get(seg_item_id) == seg_index
                ):
                    recovered.append(
                        StreamEvent(
                            type=StreamEventType.TEXT_CHUNK,
                            phase=phase,
                            item_id=seg_item_id,
                            content_kind=content_kind,
                            lifecycle="item_completed",
                        )
                    )
            return recovered

        def terminal_response_reasoning_events(
            response_obj: Any,
            *,
            recovered_from: str,
        ) -> list[StreamEvent]:
            segments: list[dict[str, Any]] = []
            output = _get_attr_or_item(response_obj, "output", []) or []
            if isinstance(output, list):
                for item in output:
                    if str(_get_attr_or_item(item, "type", "") or "") != "reasoning":
                        continue
                    item_id = str(_get_attr_or_item(item, "id", "") or "").strip()
                    summary = _get_attr_or_item(item, "summary", []) or []
                    if not isinstance(summary, list):
                        continue
                    for summary_index, part in enumerate(summary):
                        if str(_get_attr_or_item(part, "type", "") or "") not in {
                            "summary_text",
                            "text",
                        }:
                            continue
                        text = _get_attr_or_item(part, "text", "")
                        if isinstance(text, str) and text:
                            segments.append(
                                {
                                    "text": text,
                                    "item_id": item_id,
                                    "summary_index": summary_index,
                                }
                            )
            if not segments:
                return []

            terminal_summary = "".join(str(segment["text"]) for segment in segments)
            if terminal_summary == full_reasoning_summary:
                return []
            if full_reasoning_summary and not terminal_summary.startswith(
                full_reasoning_summary
            ):
                raw_done.setdefault("reasoning_reconciliation_mismatches", []).append(
                    {
                        "scope": recovered_from,
                        "streamed_chars": len(full_reasoning_summary),
                        "terminal_chars": len(terminal_summary),
                        "terminal_segments": len(segments),
                    }
                )
                return []

            recovered: list[StreamEvent] = []
            consumed_chars = len(full_reasoning_summary)
            terminal_offset = 0
            for segment in segments:
                text = str(segment["text"])
                segment_end = terminal_offset + len(text)
                if consumed_chars >= segment_end:
                    terminal_offset = segment_end
                    continue
                missing = text[max(0, consumed_chars - terminal_offset) :]
                terminal_offset = segment_end
                if not missing:
                    continue
                recovered.append(
                    StreamEvent(
                        type=StreamEventType.THINKING_CHUNK,
                        content=missing,
                        raw={
                            "provider_reasoning_type": "reasoning_summary_text",
                            "recovered_from": recovered_from,
                        },
                        item_id=str(segment["item_id"] or ""),
                        content_index=int(segment["summary_index"]),
                        content_kind="thinking",
                    )
                )
            return recovered

        expected_response_id = ""
        try:
            async for event in stream:
                # Hooks and continuation selection have run in the transport.
                # Usage needs only the actual model; full diagnostics wait
                # until the stream has been delivered.
                sent_payload = wire_request_payload or kwargs
                raw_done["model"] = str(sent_payload.get("model") or self._settings.model)
                if event is _RESPONSES_TRANSPORT_ACTIVITY:
                    yield StreamEvent(type=StreamEventType.TRANSPORT_ACTIVITY)
                    continue
                if isinstance(event, StreamEvent) and event.type in {StreamEventType.RATE_LIMITS, StreamEventType.SERVER_REASONING_INCLUDED}:
                    yield event
                    continue
                event_type = str(_get_attr_or_item(event, "type", "") or "")
                if capture_response_items.get():
                    # Sample at the native response boundary. Executable
                    # items remain data even when the normal tool decoder
                    # cannot execute that particular native item type.
                    item = _get_attr_or_item(event, "item", None)
                    if event_type == "response.output_item.done" or (
                            event_type == "response.output_item.added" and _get_attr_or_item(item, "type", "")
                            in {"function_call", "custom_tool_call", "local_shell_call", "tool_search_call"}):
                        yield StreamEvent(type=StreamEventType.TRANSPORT_ACTIVITY,
                            provider_items=[_responses_detach_provider_json(item)])
                    elif event_type == "response.completed":
                        response_obj = _get_attr_or_item(event, "response", None)
                        if response_obj is None:
                            raise ValueError("sample completion has no response")
                        reported = _get_attr_or_item(response_obj, "usage", None)
                        yield StreamEvent(type=StreamEventType.DONE,
                            response_id=str(_get_attr_or_item(response_obj, "id", "")),
                            usage=usage_info_from_openai(reported) if reported is not None else None)
                        return
                    elif event_type in {"error", "response.failed", "response.incomplete"}:
                        response_obj = _get_attr_or_item(event, "response", None)
                        reported = _get_attr_or_item(response_obj, "usage", None)
                        error = _get_attr_or_item(event, "error", None) or _get_attr_or_item(
                            response_obj, "error", None)
                        message, raw = _responses_error_event_raw(event_type, error, fallback=event_type)
                        yield StreamEvent(type=StreamEventType.ERROR, content=message, raw=raw,
                            usage=usage_info_from_openai(reported) if reported is not None else None)
                        return
                    continue
                event_response_obj = _get_attr_or_item(event, "response", None)
                event_response_id = str(
                    _get_attr_or_item(event_response_obj, "id", "") or ""
                ).strip()
                if event_response_id:
                    if event_type in {"response.created", "response.in_progress"}:
                        if not expected_response_id:
                            expected_response_id = event_response_id
                        elif expected_response_id != event_response_id:
                            yield StreamEvent(
                                type=StreamEventType.ERROR,
                                content="Responses API stream switched response_id mid-response.",
                                raw={
                                    "provider": "openai_responses",
                                    "provider_error_type": "network",
                                    "error_type": "api",
                                    "event_type": event_type,
                                    "protocol_error_code": "response_id_mismatch",
                                },
                            )
                            return
                    elif (
                        event_type in {"response.completed", "response.incomplete", "response.failed"}
                        and expected_response_id
                        and event_response_id != expected_response_id
                    ):
                        yield StreamEvent(
                            type=StreamEventType.ERROR,
                            content="Responses API terminal event response_id did not match the active response.",
                            raw={
                                "provider": "openai_responses",
                                "provider_error_type": "network",
                                "error_type": "api",
                                "event_type": event_type,
                                "protocol_error_code": "response_id_mismatch",
                            },
                        )
                        return
                response_usage = _get_attr_or_item(event_response_obj, "usage", None)
                if response_usage is not None and event_type in {"response.completed", "response.incomplete", "response.failed"}:
                    usage = usage_info_from_openai(response_usage)
                    raw_done["usage"] = _raw_usage_metadata(response_usage)
                    yield StreamEvent(
                        type=StreamEventType.USAGE,
                        usage=usage,
                        raw={"provider": "openai_responses", "model": raw_done["model"], "usage": raw_done["usage"]},
                    )
                if event_type not in _OPENAI_RESPONSE_STREAM_EVENT_TYPES:
                    error = _get_attr_or_item(event, "error", None) or _get_attr_or_item(_get_attr_or_item(event, "response", None), "error", None)
                    if error:
                        message, error_raw = _responses_error_event_raw(event_type or "untyped_error", error, fallback="Responses API stream error")
                        yield StreamEvent(type=StreamEventType.ERROR, content=f"Responses API stream error: {message}", raw=error_raw)
                        return
                    # Like Codex's SSE reader, observe forward-compatible or
                    # untyped transport frames without interpreting their
                    # payload as text, tools, permissions or success. A valid
                    # authoritative terminal is still mandatory below.
                    # Do not copy an unknown payload into diagnostic storage.
                    _append_provider_timeline(
                        provider_timeline,
                        _safe_timeline_string(redact_secrets(event_type), limit=128) if event_type else "stream.event.untyped",
                        unhandled=True,
                        sequence_number=_get_attr_or_item(event, "sequence_number", None),
                    )
                    # Codex measures idle time at the SSE frame boundary,
                    # before interpreting its payload. Keep that liveness
                    # without exposing unknown data as model content.
                    yield StreamEvent(type=StreamEventType.TRANSPORT_ACTIVITY)
                    continue
                if event_type:
                    if not accept_response_sequence(str(event_type), event):
                        continue
                    if saw_terminal_response_event:
                        post_terminal: dict[str, Any] = {"event_type": str(event_type)}
                        sequence_number = _get_attr_or_item(
                            event, "sequence_number", None
                        )
                        if isinstance(sequence_number, int) and not isinstance(
                            sequence_number, bool
                        ):
                            post_terminal["sequence_number"] = sequence_number
                        raw_done.setdefault("post_terminal_events", []).append(
                            post_terminal
                        )
                        continue
                    _append_provider_timeline(
                        provider_timeline,
                        str(event_type),
                        **_response_timeline_fields(str(event_type), event),
                    )

                if event_type in _OPENAI_UNSUPPORTED_RESPONSE_STREAM_EVENTS or (
                    event_type.startswith("response.custom_tool_call_input.") and not custom_fields
                ):
                    feature = (
                        "audio_output"
                        if event_type.startswith("response.audio.")
                        else "custom_tool_execution"
                    )
                    yield StreamEvent(
                        type=StreamEventType.ERROR,
                        content=(
                            "Responses API returned a stream feature that "
                            f"MiniCode cannot safely project: {feature}"
                        ),
                        raw={
                            "provider": "openai_responses",
                            "provider_error_type": "protocol",
                            "error_type": "api",
                            "event_type": event_type,
                            "protocol_error_code": "unsupported_stream_feature",
                            "feature": feature,
                        },
                    )
                    return

                # 文本内容增量
                if event_type == "response.output_text.delta":
                    delta = getattr(event, "delta", "")
                    if delta:
                        key = _responses_text_key(event)
                        emitted_delta = append_response_text_delta(
                            key,
                            delta,
                            event_type=event_type,
                        )
                        if not emitted_delta:
                            continue
                        full_text += emitted_delta
                        message_phase = _response_message_phase_for_event(
                            event, response_message_phases
                        )
                        raw_text = _raw_text_delta_metadata(
                            "openai_responses",
                            usage_obj=getattr(event, "usage", None),
                            message_phase=message_phase,
                        )
                        yield StreamEvent(
                            type=StreamEventType.TEXT_CHUNK,
                            content=emitted_delta,
                            raw=raw_text,
                            phase=message_phase,
                            item_id=str(_get_attr_or_item(event, "item_id", "") or ""),
                            content_index=(
                                _get_attr_or_item(event, "content_index", None)
                                if isinstance(
                                    _get_attr_or_item(event, "content_index", None), int
                                )
                                else None
                            ),
                            content_kind="text",
                        )

                # Capture provider-native citations (url_citation annotations)
                # from the completed output text. Attached to the DONE event's
                # raw metadata so the frontend can bind [1] [2] markers to real
                # sources instead of relying solely on tool-call heuristics.
                elif event_type == "response.output_text.done":
                    message_phase = str(
                        _get_attr_or_item(event, "phase", "") or ""
                    ).strip()
                    if message_phase:
                        item_id = str(
                            _get_attr_or_item(event, "item_id", "") or ""
                        ).strip()
                        output_index = _get_attr_or_item(event, "output_index", None)
                        _record_response_message_phase(
                            response_message_phases,
                            item_id=item_id,
                            output_index=output_index
                            if isinstance(output_index, int)
                            else None,
                            phase=message_phase,
                        )
                    message_phase = message_phase or _response_message_phase_for_event(
                        event, response_message_phases
                    )
                    merge_citations(_extract_url_citations(event))
                    item_id = str(_get_attr_or_item(event, "item_id", "") or "")
                    content_index = _get_attr_or_item(event, "content_index", None)
                    recovered_text = reconcile_terminal_text(
                        _responses_text_key(event),
                        _get_attr_or_item(event, "text", ""),
                        event_type=event_type,
                        terminal=True,
                    )
                    full_text += recovered_text
                    yield StreamEvent(
                        type=StreamEventType.TEXT_CHUNK,
                        content=recovered_text,
                        raw=(
                            {
                                "provider": "openai_responses",
                                "recovered_from": "response.output_text.done",
                            }
                            if recovered_text
                            else {}
                        ),
                        phase=message_phase,
                        item_id=item_id,
                        content_index=content_index
                        if isinstance(content_index, int)
                        else None,
                        content_kind="text",
                        lifecycle="end",
                    )

                elif event_type == "response.output_text.annotation.added":
                    merge_citations(_extract_url_citations(event))

                elif event_type == "response.refusal.delta":
                    delta = _get_attr_or_item(event, "delta", "")
                    if isinstance(delta, str) and delta:
                        key = _responses_text_key(event)
                        emitted_delta = append_response_text_delta(
                            key,
                            delta,
                            event_type=event_type,
                        )
                        if not emitted_delta:
                            continue
                        full_text += emitted_delta
                        message_phase = _response_message_phase_for_event(
                            event, response_message_phases
                        )
                        raw_text = _raw_text_delta_metadata(
                            "openai_responses",
                            usage_obj=_get_attr_or_item(event, "usage", None),
                            message_phase=message_phase,
                        )
                        raw_text["provider_refusal"] = True
                        yield StreamEvent(
                            type=StreamEventType.TEXT_CHUNK,
                            content=emitted_delta,
                            raw=raw_text,
                            phase=message_phase,
                            item_id=str(_get_attr_or_item(event, "item_id", "") or ""),
                            content_index=(
                                _get_attr_or_item(event, "content_index", None)
                                if isinstance(
                                    _get_attr_or_item(event, "content_index", None),
                                    int,
                                )
                                else None
                            ),
                            content_kind="refusal",
                        )

                elif event_type == "response.refusal.done":
                    message_phase = _response_message_phase_for_event(
                        event, response_message_phases
                    )
                    item_id = str(_get_attr_or_item(event, "item_id", "") or "")
                    content_index = _get_attr_or_item(event, "content_index", None)
                    recovered_text = reconcile_terminal_text(
                        _responses_text_key(event),
                        _get_attr_or_item(event, "refusal", ""),
                        event_type=event_type,
                        terminal=True,
                    )
                    full_text += recovered_text
                    raw_text = {
                        "provider": "openai_responses",
                        "provider_refusal": True,
                    }
                    if recovered_text:
                        raw_text["recovered_from"] = "response.refusal.done"
                    yield StreamEvent(
                        type=StreamEventType.TEXT_CHUNK,
                        content=recovered_text,
                        raw=raw_text,
                        phase=message_phase,
                        item_id=item_id,
                        content_index=(
                            content_index if isinstance(content_index, int) else None
                        ),
                        content_kind="refusal",
                        lifecycle="end",
                    )

                elif event_type in {
                    "response.content_part.added",
                    "response.content_part.done",
                }:
                    part = _get_attr_or_item(event, "part", None)
                    part_type = str(_get_attr_or_item(part, "type", "") or "").strip()
                    merge_citations(_extract_url_citations(part))
                    if part_type in {"output_text", "text"}:
                        terminal_text = _get_attr_or_item(part, "text", "")
                        content_kind = "text"
                    elif part_type == "refusal":
                        terminal_text = _get_attr_or_item(part, "refusal", "")
                        content_kind = "refusal"
                    else:
                        terminal_text = ""
                        content_kind = part_type
                    recovered_text = reconcile_terminal_text(
                        _responses_text_key(event),
                        terminal_text,
                        event_type=event_type,
                        terminal=event_type == "response.content_part.done",
                    )
                    if recovered_text:
                        full_text += recovered_text
                        raw_text = {
                            "provider": "openai_responses",
                            "recovered_from": event_type,
                        }
                        if content_kind == "refusal":
                            raw_text["provider_refusal"] = True
                        yield StreamEvent(
                            type=StreamEventType.TEXT_CHUNK,
                            content=recovered_text,
                            raw=raw_text,
                            phase=_response_message_phase_for_event(
                                event,
                                response_message_phases,
                            ),
                            item_id=str(_get_attr_or_item(event, "item_id", "") or ""),
                            content_index=(
                                _get_attr_or_item(event, "content_index", None)
                                if isinstance(
                                    _get_attr_or_item(event, "content_index", None),
                                    int,
                                )
                                else None
                            ),
                            content_kind=content_kind,
                        )

                # 推理摘要增量（GPT-5 / o-series via Responses API）
                elif event_type == "response.reasoning_summary_text.delta":
                    if uses_sequential_cutoff_summaries:
                        yield StreamEvent(type=StreamEventType.TRANSPORT_ACTIVITY)
                        continue
                    delta = getattr(event, "delta", "")
                    if delta:
                        delta_text = append_reasoning_summary_delta(
                            event,
                            delta,
                            event_type=event_type,
                        )
                        if not delta_text:
                            continue
                        full_reasoning_summary += delta_text
                        yield StreamEvent(
                            type=StreamEventType.THINKING_CHUNK,
                            content=delta_text,
                            raw={"provider_reasoning_type": "reasoning_summary_text"},
                            item_id=str(_get_attr_or_item(event, "item_id", "") or ""),
                            content_index=(
                                _get_attr_or_item(event, "summary_index", None)
                                if isinstance(
                                    _get_attr_or_item(event, "summary_index", None), int
                                )
                                else None
                            ),
                            content_kind="thinking",
                        )

                elif event_type == "response.reasoning_summary_part.added":
                    if uses_sequential_cutoff_summaries:
                        yield StreamEvent(type=StreamEventType.TRANSPORT_ACTIVITY)
                        continue
                    part = _get_attr_or_item(event, "part", None)
                    initial_text = _get_attr_or_item(part, "text", "")
                    if isinstance(initial_text, str) and initial_text:
                        missing_summary = reconcile_reasoning_summary(
                            event,
                            initial_text,
                            event_type=event_type,
                            terminal=False,
                        )
                        if not missing_summary:
                            continue
                        full_reasoning_summary += missing_summary
                        yield StreamEvent(
                            type=StreamEventType.THINKING_CHUNK,
                            content=missing_summary,
                            raw={"provider_reasoning_type": "reasoning_summary_text"},
                            item_id=str(_get_attr_or_item(event, "item_id", "") or ""),
                            content_index=(
                                _get_attr_or_item(event, "summary_index", None)
                                if isinstance(
                                    _get_attr_or_item(event, "summary_index", None),
                                    int,
                                )
                                else None
                            ),
                            content_kind="thinking",
                        )

                elif event_type in {
                    "response.reasoning_summary_text.done",
                    "response.reasoning_summary_part.done",
                }:
                    if uses_sequential_cutoff_summaries and (
                        event_type != "response.reasoning_summary_text.done"
                        or not active_reasoning_item_id
                        or _get_attr_or_item(event, "item_id", "") != active_reasoning_item_id
                    ):
                        yield StreamEvent(type=StreamEventType.TRANSPORT_ACTIVITY)
                        continue
                    part = _get_attr_or_item(event, "part", None)
                    terminal_text = _get_attr_or_item(
                        event, "text", ""
                    ) or _get_attr_or_item(part, "text", "")
                    missing_summary = reconcile_reasoning_summary(
                        event,
                        terminal_text,
                        event_type=event_type,
                        terminal=True,
                    )
                    if missing_summary:
                        full_reasoning_summary += missing_summary
                        yield StreamEvent(
                            type=StreamEventType.THINKING_CHUNK,
                            content=missing_summary,
                            raw={
                                "provider_reasoning_type": "reasoning_summary_text",
                                "recovered_from": event_type,
                            },
                            item_id=str(_get_attr_or_item(event, "item_id", "") or ""),
                            content_index=(
                                _get_attr_or_item(event, "summary_index", None)
                                if isinstance(
                                    _get_attr_or_item(event, "summary_index", None),
                                    int,
                                )
                                else None
                            ),
                            content_kind="thinking",
                            lifecycle="end",
                        )

                elif event_type in {
                    "response.reasoning_text.delta",
                    "response.reasoning_text.done",
                }:
                    # Raw provider reasoning is deliberately not emitted as a
                    # StreamEvent.  The agent-loop projection also rejects
                    # non-summary reasoning, but enforcing the boundary here
                    # protects every adapter consumer (including direct stream
                    # callers) from accidentally exposing private chain-of-
                    # thought.  The content-free provider timeline recorded
                    # above still preserves event/index/length diagnostics.
                    yield StreamEvent(type=StreamEventType.TRANSPORT_ACTIVITY)

                elif event_type == "response.output_item.added":
                    item = _get_attr_or_item(event, "item", None)
                    item_type = str(_get_attr_or_item(item, "type", "") or "").strip()
                    if uses_sequential_cutoff_summaries and item_type in {"reasoning", "message"}:
                        active_reasoning_item_id = str(_get_attr_or_item(item, "id", "") or "") if item_type == "reasoning" else ""
                    output_index = _get_attr_or_item(event, "output_index", None)
                    output_index_value = (
                        output_index if isinstance(output_index, int) else None
                    )
                    item_metadata = _response_output_item_activity_metadata(item)
                    metadata_item_id = str(item_metadata.get("id") or "")
                    if metadata_item_id:
                        response_output_item_metadata[metadata_item_id] = item_metadata
                    if output_index_value is not None:
                        response_output_item_metadata[
                            f"output_index:{output_index_value}"
                        ] = item_metadata
                    if item_type in _OPENAI_UNSUPPORTED_EXECUTABLE_OUTPUT_ITEMS or (
                        item_type == "custom_tool_call" and _get_attr_or_item(item, "name", "") not in custom_fields
                    ):
                        yield StreamEvent(
                            type=StreamEventType.ERROR,
                            content=(
                                "Responses API returned an executable output item "
                                f"that MiniCode cannot safely run: {item_type}"
                            ),
                            raw={
                                "provider": "openai_responses",
                                "provider_error_type": "protocol",
                                "error_type": "api",
                                "event_type": event_type,
                                "output_item_type": item_type,
                            },
                        )
                        return
                    activity = _openai_output_item_activity(
                        item,
                        output_index=output_index_value,
                        item_metadata=response_output_item_metadata,
                    )
                    if activity is not None:
                        if accept_provider_activity(activity):
                            yield StreamEvent(
                                type=StreamEventType.PROVIDER_ACTIVITY,
                                provider_activity=activity,
                            )
                    if item_type == "message":
                        item_id = str(_get_attr_or_item(item, "id", "") or "").strip()
                        phase = str(_get_attr_or_item(item, "phase", "") or "").strip()
                        _record_response_message_phase(
                            response_message_phases,
                            item_id=item_id,
                            output_index=output_index_value,
                            phase=phase,
                        )
                        yield StreamEvent(
                            type=StreamEventType.TEXT_CHUNK,
                            phase=phase,
                            item_id=item_id,
                            content_index=None,
                            content_kind="text",
                            lifecycle="start",
                        )
                    elif _responses_client_tool_item(item_type, item):
                        is_search = item_type == "tool_search_call"
                        item_id = str(_get_attr_or_item(item, "id", "") or "").strip()
                        call_id = str(_get_attr_or_item(item, "call_id", "") or (item_id if item_type == "tool_search_call" else "")).strip()
                        name = "tool_search" if item_type == "tool_search_call" else str(_get_attr_or_item(item, "name", "") or "").strip()
                        if not call_id:
                            yield _responses_tool_protocol_error(
                                "missing_function_call_id",
                                event_type=event_type,
                                item_id=item_id,
                            )
                            return
                        existing_slot = response_tool_items.get((call_id, is_search)) or response_tool_items.get((item_id, is_search))
                        if (
                            existing_slot is not None
                            and existing_slot.get("started") == "true"
                        ):
                            yield _responses_tool_protocol_error(
                                "duplicate_function_call_start",
                                event_type=event_type,
                                item_id=item_id,
                                call_id=call_id or item_id,
                            )
                            return
                        initial_arguments = _get_attr_or_item(item, "input" if item_type == "custom_tool_call" else "arguments", "")
                        if item_type == "tool_search_call":
                            initial_arguments = json.dumps(
                                _responses_detach_provider_json(initial_arguments),
                                ensure_ascii=False,
                            )
                        slot = existing_slot or {
                            "id": call_id or item_id,
                            "item_id": item_id,
                            "name": "",
                            "arguments": "",
                        }
                        slot.update(
                            {
                                "id": call_id or item_id,
                                "item_id": item_id,
                                "name": name or slot.get("name", ""),
                                "namespace": _get_attr_or_item(item, "namespace", "") or "",
                                "encrypted_function_args": deepcopy(_get_attr_or_item(item, "encrypted_function_args", None)),
                                "started": "true",
                            }
                        )
                        if isinstance(initial_arguments, str) and initial_arguments:
                            slot["arguments"] = initial_arguments
                        response_tool_items[call_id, is_search] = slot
                        if item_id:
                            response_tool_items[item_id, is_search] = slot
                        if name:
                            native_namespace = _get_attr_or_item(item, "namespace", "") or ""
                            runtime_name = f"{native_namespace}__{name}" if native_namespace and native_namespace != "functions" else name
                            yield StreamEvent(
                                type=StreamEventType.TOOL_CALL_START,
                                tool_call_start=ToolCallStartEvent(
                                    id=call_id or item_id,
                                    name=runtime_name,
                                    index=response_tool_start_count,
                                    native_namespace=native_namespace, native_name=name,
                                ),
                            )
                            response_tool_start_count += 1

                elif event_type == "response.output_item.done":
                    item = _get_attr_or_item(event, "item", None)
                    closed_item = _responses_provider_item_from_output(item)
                    if closed_item is not None:
                        closed_response_items.append(closed_item)
                    item_type = str(_get_attr_or_item(item, "type", "") or "").strip()
                    if item_type == "reasoning" and _get_attr_or_item(item, "id", "") == active_reasoning_item_id:
                        active_reasoning_item_id = ""
                    output_index = _get_attr_or_item(event, "output_index", None)
                    output_index_value = (
                        output_index if isinstance(output_index, int) else None
                    )
                    if item_type in _OPENAI_UNSUPPORTED_EXECUTABLE_OUTPUT_ITEMS or (
                        item_type == "custom_tool_call" and _get_attr_or_item(item, "name", "") not in custom_fields
                    ):
                        yield StreamEvent(
                            type=StreamEventType.ERROR,
                            content=(
                                "Responses API completed an executable output item "
                                f"that MiniCode cannot safely run: {item_type}"
                            ),
                            raw={
                                "provider": "openai_responses",
                                "provider_error_type": "protocol",
                                "error_type": "api",
                                "event_type": event_type,
                                "output_item_type": item_type,
                            },
                        )
                        return
                    activity = _openai_output_item_activity(
                        item,
                        output_index=output_index_value,
                        item_metadata=response_output_item_metadata,
                        terminal_status="completed",
                    )
                    if accept_provider_activity(activity):
                        yield StreamEvent(
                            type=StreamEventType.PROVIDER_ACTIVITY,
                            provider_activity=activity,
                        )
                    if item_type == "message":
                        # Publish the item boundary independently of response completion.
                        completed_message, content_token_count = _responses_message_from_output(item)
                        msg_item_id = str(_get_attr_or_item(item, "id", "") or "").strip()
                        if msg_item_id and completed_message.get("role") == "assistant":
                            position = output_index_value if output_index_value is not None else (
                                len(closed_response_items) + len(completed_messages)
                            )
                            completed_messages.setdefault(msg_item_id, (position, completed_message))
                        msg_phase = str(_get_attr_or_item(item, "phase", "") or "").strip()
                        msg_content = _get_attr_or_item(item, "content", []) or []
                        if isinstance(msg_content, list):
                            for content_index, part in enumerate(msg_content):
                                part_type = str(_get_attr_or_item(part, "type", "") or "")
                                if part_type in {"output_text", "text"}:
                                    part_text = _get_attr_or_item(part, "text", "")
                                    part_kind = "text"
                                elif part_type == "refusal":
                                    part_text = _get_attr_or_item(part, "refusal", "")
                                    part_kind = "refusal"
                                else:
                                    continue
                                if not isinstance(part_text, str) or not part_text:
                                    continue
                                part_key = (
                                    f"item:{msg_item_id}:content:{content_index}"
                                    if msg_item_id
                                    else (
                                        f"output:{output_index_value}:content:{content_index}"
                                        if output_index_value is not None
                                        else f"content:{content_index}"
                                    )
                                )
                                if part_key not in response_text_by_item:
                                    fallback_keys: list[str] = []
                                    if output_index_value is not None:
                                        fallback_keys.append(
                                            f"output:{output_index_value}:content:{content_index}"
                                        )
                                    anon_key = f"output:0:content:{content_index}"
                                    if anon_key not in fallback_keys:
                                        fallback_keys.append(anon_key)
                                    for fallback_key in fallback_keys:
                                        if (
                                            fallback_key != part_key
                                            and fallback_key in response_text_by_item
                                            and fallback_key not in terminal_response_text_keys
                                            and part_text.startswith(response_text_by_item[fallback_key])
                                        ):
                                            response_text_by_item[part_key] = response_text_by_item.pop(fallback_key)
                                            if fallback_key in response_text_last_source:
                                                response_text_last_source[part_key] = response_text_last_source.pop(fallback_key)
                                            break
                                recovered_text = reconcile_terminal_text(
                                    part_key,
                                    part_text,
                                    event_type=event_type,
                                    terminal=True,
                                )
                                if recovered_text:
                                    full_text += recovered_text
                                    raw_text = _raw_text_delta_metadata(
                                        "openai_responses",
                                        message_phase=msg_phase,
                                    )
                                    raw_text["recovered_from"] = event_type
                                    if part_kind == "refusal":
                                        raw_text["provider_refusal"] = True
                                    yield StreamEvent(
                                        type=StreamEventType.TEXT_CHUNK,
                                        content=recovered_text,
                                        raw=raw_text,
                                        phase=msg_phase,
                                        item_id=msg_item_id,
                                        content_index=content_index,
                                        content_kind=part_kind,
                                    )
                        yield StreamEvent(
                            type=StreamEventType.TEXT_CHUNK,
                            phase=msg_phase,
                            item_id=msg_item_id,
                            content_kind="text",
                            lifecycle="item_completed",
                            raw={"provider": "openai_responses"},
                            provider_items=[completed_message],
                            content_token_count=content_token_count,
                        )
                    if _responses_client_tool_item(item_type, item):
                        tool_call, protocol_error = finalize_response_function_call(
                            item,
                            event_type=event_type,
                        )
                        if protocol_error is not None:
                            yield protocol_error
                            return
                        if tool_call is not None:
                            pending_tool_calls.append(tool_call)
                        else:
                            call_id = str(_get_attr_or_item(item, "call_id", "") or _get_attr_or_item(item, "id", ""))
                            tool_call = next((call for call in pending_tool_calls if call.id == call_id
                                              and (call.native_type == "tool_search_call") == (item_type == "tool_search_call")), None)
                        if tool_call is not None:
                            yield StreamEvent(
                                type=StreamEventType.TOOL_CALL, tool_calls=[tool_call],
                                tool_calls_final=False, tool_calls_committed=True,
                                provider_items=list(closed_response_items),
                            )

                elif event_type in {"response.function_call_arguments.delta", "response.custom_tool_call_input.delta"}:
                    event_call_id = str(getattr(event, "call_id", "") or "").strip()
                    item_id = str(getattr(event, "item_id", "") or "").strip()
                    call_id = event_call_id or item_id
                    delta = str(getattr(event, "delta", "") or "")
                    if not call_id:
                        yield _responses_tool_protocol_error(
                            "missing_function_call_id",
                            event_type=event_type,
                            item_id=item_id,
                        )
                        return
                    if any(
                        (key, False) in finalized_response_tool_shapes
                        for key in (event_call_id, item_id)
                        if key
                    ):
                        yield _responses_tool_protocol_error(
                            "function_delta_after_done",
                            event_type=event_type,
                            item_id=item_id,
                            call_id=event_call_id or item_id,
                        )
                        return
                    if delta:
                        slot = response_tool_items.get((call_id, False)) or response_tool_items.get((item_id, False))
                        if slot is None:
                            slot = {
                                "id": event_call_id,
                                "item_id": item_id,
                                "name": str(
                                    _get_attr_or_item(event, "name", "") or ""
                                ).strip(),
                                "arguments": "",
                                "started": "false",
                            }
                            response_tool_items[call_id, False] = slot
                            if item_id and item_id != call_id:
                                response_tool_items[item_id, False] = slot
                        slot["arguments"] += delta
                        partial_arguments = slot["arguments"]
                        if event_type == "response.custom_tool_call_input.delta":
                            if slot["name"] not in custom_fields:
                                yield _responses_tool_protocol_error(
                                    "unoffered_custom_tool", event_type=event_type, call_id=call_id,
                                )
                                return
                            # The UI and tool preflight consume canonical object
                            # arguments even when the provider streams raw text.
                            partial_arguments = json.dumps({custom_fields[slot["name"]]: partial_arguments}, ensure_ascii=False)
                        # Each delta re-parses the whole argument string
                        # downstream; emit the first one, then every 128 bytes.
                        # The .done event carries the complete arguments.
                        pending_bytes = response_tool_delta_bytes.get(id(slot), _DELTA_DEBOUNCE_BYTES) + len(delta)
                        if pending_bytes >= _DELTA_DEBOUNCE_BYTES:
                            response_tool_delta_bytes[id(slot)] = 0
                            yield StreamEvent(
                                type=StreamEventType.TOOL_CALL_DELTA,
                                tool_call_delta=ToolCallDeltaEvent(
                                    id=slot.get("id") or call_id,
                                    partial_arguments=partial_arguments,
                                ),
                            )
                        else:
                            response_tool_delta_bytes[id(slot)] = pending_bytes

                # 函数调用
                elif event_type in {"response.function_call_arguments.done", "response.custom_tool_call_input.done"}:
                    tool_call, protocol_error = finalize_response_function_call(
                        event,
                        event_type=event_type,
                    )
                    if protocol_error is not None:
                        yield protocol_error
                        return
                    if tool_call is not None:
                        pending_tool_calls.append(tool_call)
                        prefetch_event = _prefetch_tool_call_event([tool_call])
                        if prefetch_event is not None:
                            yield prefetch_event

                elif event_type in _OPENAI_PROVIDER_ACTIVITY_EVENTS:
                    activity = _openai_provider_activity(
                        event_type,
                        event,
                        response_output_item_metadata,
                    )
                    if accept_provider_activity(activity):
                        yield StreamEvent(
                            type=StreamEventType.PROVIDER_ACTIVITY,
                            provider_activity=activity,
                        )

                elif event_type == "response.image_generation_call.partial_image":
                    # Partial images replace one another at the provider. Emitting
                    # each base64 frame as a new chat image would create a noisy
                    # gallery of obsolete previews, so keep bytes out of the
                    # transcript and project one stable generating activity. The
                    # completed image is recovered from response.completed.output.
                    activity = _openai_provider_activity(
                        "response.image_generation_call.generating",
                        event,
                        response_output_item_metadata,
                    )
                    if accept_provider_activity(activity):
                        yield StreamEvent(
                            type=StreamEventType.PROVIDER_ACTIVITY,
                            provider_activity=activity,
                        )

                elif event_type == "response.completed" or (
                    event_type == "response.incomplete"
                    and _response_finish_reason(getattr(event, "response", None)).strip().lower() == "interrupted"
                ):
                    response_obj = getattr(event, "response", None)
                    completed_response_end_turn = (
                        False if event_type == "response.incomplete"
                        else _get_attr_or_item(response_obj, "end_turn", None)
                    )
                    if not response_obj:
                        # A terminal frame with no response object carries no
                        # usage, finish_reason or output. Marking the stream
                        # terminal here would let the eof guard below pass and
                        # emit a successful zero-usage DONE, so refuse exactly
                        # like the unclassified-event branch does.
                        yield StreamEvent(
                            type=StreamEventType.ERROR,
                            content=(
                                "Responses API sent response.completed without a "
                                "response object."
                            ),
                            raw={
                                "provider": "openai_responses",
                                "provider_error_type": "protocol",
                                "error_type": "api",
                                "event_type": event_type,
                                "protocol_error_code": (
                                    "terminal_event_without_response"
                                ),
                            },
                        )
                        return
                    saw_terminal_response_event = True
                    unsupported_items = _unsupported_response_output_item_types(
                        response_obj, custom_fields
                    )
                    if unsupported_items:
                        yield StreamEvent(
                            type=StreamEventType.ERROR,
                            content=(
                                "Responses API completed unsupported executable "
                                "output items: " + ", ".join(unsupported_items)
                            ),
                            raw={
                                "provider": "openai_responses",
                                "provider_error_type": "protocol",
                                "error_type": "api",
                                "event_type": event_type,
                                "output_item_types": unsupported_items,
                            },
                        )
                        return
                    for activity in _openai_terminal_output_activities(
                        response_obj,
                        response_output_item_metadata,
                    ):
                        if accept_provider_activity(activity):
                            yield StreamEvent(
                                type=StreamEventType.PROVIDER_ACTIVITY,
                                provider_activity=activity,
                            )
                    finish_reason = _response_finish_reason(response_obj)
                    for image_data in _extract_response_images(response_obj):
                        yield StreamEvent(
                            type=StreamEventType.IMAGE_CHUNK,
                            image_data=image_data,
                            image_media_type="image/png",
                        )
                    usage_obj = getattr(response_obj, "usage", None)
                    output_items = _extract_response_output_items(response_obj)
                    response_id = str(
                        _get_attr_or_item(response_obj, "id", "") or ""
                    ).strip()
                    # end_turn controls further sampling. A scalar answer cannot
                    # represent the ordered history of multiple or empty items.
                    completed_response_provider_items = _responses_provider_items_from_response(
                        response_obj, include_messages=True, completed_messages=completed_messages,
                    )
                    if websocket_request is not None and websocket_request.drain_sent:
                        # A Lite steer may finish with stale or missing terminal
                        # text. Only OutputItemDone committed a message. Keep
                        # the same ordered items in history and the WS prefix.
                        completed_response_provider_items = [
                            item for item in completed_response_provider_items
                            if item.get("type") != "message" or item.get("id") in completed_messages
                        ]
                        websocket_request.response = {"id": response_id, "output": completed_response_provider_items}
                        completed_response_end_turn = False
                        raw_done["steer_drain"] = True
                    if completed_response_end_turn is not False:
                        completed_response_provider_items = [
                            item for item in completed_response_provider_items
                            if item.get("type") != "message" or (
                                item.get("role") == "assistant"
                                and item.get("status") in (None, "completed")
                                and isinstance(item.get("content"), (str, list))
                            )
                        ]
                    terminal_tool_calls = _responses_tool_calls_from_provider_items(
                        completed_response_provider_items, custom_fields
                    )
                    completed_response_message_phase = (
                        _responses_message_phase_from_response(response_obj)
                    )
                    raw_done.update(
                        {
                            "provider": "openai_responses",
                            "model": raw_done["model"],
                            "event_type": event_type,
                            "finish_reason": finish_reason,
                            "usage": _raw_usage_metadata(usage_obj),
                        }
                    )
                    if response_id:
                        raw_done["response_id_hash"] = _short_sha256(response_id)
                    if output_items:
                        raw_done["output_items"] = output_items
                    if completed_response_provider_items:
                        raw_done["provider_items_summary"] = (
                            _responses_provider_items_metadata(
                                completed_response_provider_items
                            )
                        )
                    if completed_response_message_phase:
                        raw_done["response_message_phase"] = (
                            completed_response_message_phase
                        )
                    raw_done["safety"] = _provider_trace_safety(output_items)
                    for recovered_event in terminal_response_reasoning_events(
                        response_obj,
                        recovered_from=event_type,
                    ):
                        full_reasoning_summary += recovered_event.content
                        yield recovered_event
                    if raw_done.get("steer_drain"):
                        break
                    for recovered_event in terminal_response_text_events(
                        response_obj,
                        recovered_from=event_type,
                    ):
                        full_text += recovered_event.content
                        yield recovered_event
                    break
                elif event_type == "response.incomplete":
                    response_obj = getattr(event, "response", None)
                    unsupported_items = _unsupported_response_output_item_types(
                        response_obj, custom_fields
                    )
                    if unsupported_items:
                        yield StreamEvent(
                            type=StreamEventType.ERROR,
                            content=(
                                "Responses API returned unsupported executable "
                                "output items before completion: "
                                + ", ".join(unsupported_items)
                            ),
                            raw={
                                "provider": "openai_responses",
                                "provider_error_type": "protocol",
                                "error_type": "api",
                                "event_type": event_type,
                                "output_item_types": unsupported_items,
                            },
                        )
                        return
                    for activity in _openai_terminal_output_activities(
                        response_obj,
                        response_output_item_metadata,
                    ):
                        if accept_provider_activity(activity):
                            yield StreamEvent(
                                type=StreamEventType.PROVIDER_ACTIVITY,
                                provider_activity=activity,
                            )
                    finish_reason = (
                        _response_finish_reason(response_obj) or "incomplete"
                    )
                    output_items = _extract_response_output_items(response_obj)
                    if finish_reason.strip().lower() in _RESPONSES_MAX_OUTPUT_REASONS:
                        saw_terminal_response_event = True
                        usage_obj = _get_attr_or_item(response_obj, "usage", None)
                        completed_response_provider_items = (
                            _responses_provider_items_from_response(response_obj)
                        )
                        # Only OutputItemDone commits a message. The incomplete
                        # terminal array may omit closed items or contain an
                        # uncommitted tail that must never enter future input.
                        for position, message in sorted(completed_messages.values(), key=lambda pair: pair[0]):
                            completed_response_provider_items.insert(position, message)
                        terminal_tool_calls = _responses_tool_calls_from_provider_items(
                            completed_response_provider_items, custom_fields
                        )
                        completed_response_message_phase = (
                            _responses_message_phase_from_response(response_obj)
                        )
                        raw_done.update(
                            {
                                "provider": "openai_responses",
                                "model": raw_done["model"],
                                "event_type": event_type,
                                "finish_reason": finish_reason,
                                "usage": _raw_usage_metadata(usage_obj),
                                "output_items": output_items,
                                "safety": _provider_trace_safety(output_items),
                            }
                        )
                        for recovered_event in terminal_response_reasoning_events(
                            response_obj,
                            recovered_from="response.incomplete",
                        ):
                            full_reasoning_summary += recovered_event.content
                            yield recovered_event
                        for recovered_event in terminal_response_text_events(
                            response_obj,
                        recovered_from="response.incomplete",
                        ):
                            full_text += recovered_event.content
                            yield recovered_event
                        break
                    incomplete_raw: dict[str, Any] = {
                        "provider": "openai_responses",
                        "model": raw_done["model"],
                        "event_type": event_type,
                        "finish_reason": finish_reason,
                        "output_items": output_items,
                        "safety": _provider_trace_safety(output_items),
                    }
                    if finish_reason.strip().lower() == "content_filter":
                        incomplete_raw.update(
                            {
                                "provider_error_type": ProviderErrorType.CONTENT_FILTER.value,
                                "provider_error_code": RESPONSES_CONTENT_FILTER_INCOMPLETE_CODE,
                                "error_type": LLMErrorType.BLOCKED.value,
                            }
                        )
                    yield StreamEvent(
                        type=StreamEventType.ERROR,
                        content=(
                            f"Incomplete response returned, reason: {finish_reason}"
                        ),
                        raw=incomplete_raw,
                    )
                    return
                elif event_type == "response.failed":
                    response_obj = _get_attr_or_item(event, "response", None)
                    for activity in _openai_terminal_output_activities(
                        response_obj,
                        response_output_item_metadata,
                    ):
                        if accept_provider_activity(activity):
                            yield StreamEvent(
                                type=StreamEventType.PROVIDER_ACTIVITY,
                                provider_activity=activity,
                            )
                    error = (
                        _get_attr_or_item(event, "error", None)
                        or _get_attr_or_item(response_obj, "error", None)
                        or event
                    )
                    message, error_raw = _responses_error_event_raw(
                        event_type,
                        error,
                        fallback="Responses API response failed",
                    )
                    yield StreamEvent(
                        type=StreamEventType.ERROR,
                        content=f"Responses API response failed: {message}",
                        raw=error_raw,
                        provider_items=closed_items(),
                    )
                    return
                elif event_type in {"error", "response.error"}:
                    # Pass the whole envelope: the wrapped form carries the
                    # authoritative HTTP status and Retry-After headers outside
                    # the nested error object (Source responses_websocket.rs
                    # reads both layers).
                    error = event
                    message, error_raw = _responses_error_event_raw(
                        event_type,
                        error,
                        fallback="Responses API stream error",
                    )
                    yield StreamEvent(
                        type=StreamEventType.ERROR,
                        content=f"Responses API error: {message}",
                        raw=error_raw,
                    )
                    return
                elif event_type in _OPENAI_PASSIVE_RESPONSE_STREAM_EVENTS:
                    yield StreamEvent(type=StreamEventType.TRANSPORT_ACTIVITY)
                else:
                    # Every event in the installed SDK union is explicitly
                    # classified above. Reaching this branch means the local
                    # allow-list and parser drifted apart; do not silently turn
                    # an unhandled event into a successful response.
                    yield StreamEvent(
                        type=StreamEventType.ERROR,
                        content=(
                            "Responses API stream event was recognized but not "
                            f"handled: {event_type}"
                        ),
                        raw={
                            "provider": "openai_responses",
                            "provider_error_type": "protocol",
                            "error_type": "api",
                            "event_type": event_type,
                            "protocol_error_code": "unclassified_stream_event",
                        },
                    )
                    return
        except LifecycleStaleError:
            raise
        except Exception as exc:
            logger.error("%s", _adapter_error_content("Responses API 流式解析异常", exc))
            raw = _adapter_error_raw(exc, "openai_responses")
            # responses_websocket.rs:682–686,1036–1040. A peer close is a
            # stream failure even if the peer sent a normal close frame.
            disconnected = websocket_request.disconnect_reason if websocket_request is not None else None
            if disconnected:
                raw.update(event_type="websocket_closed", provider_error_message=disconnected)
            yield StreamEvent(
                type=StreamEventType.ERROR,
                content=_adapter_error_content("LLM 流式响应异常", exc),
                raw=raw,
                provider_items=closed_items() if disconnected else [],
            )
            return
        finally:
            await _close_async_iterator(stream)

        if not saw_terminal_response_event:
            yield StreamEvent(
                type=StreamEventType.ERROR,
                content="Responses API stream ended before a terminal response event.",
                provider_items=closed_items(),
                raw={
                    "provider": "openai_responses",
                    "event_type": "eof_without_terminal",
                    "provider_error_type": "network",
                    "provider_error_code": "eof_without_terminal",
                },
            )
            return

        # The terminal response is authoritative for executable calls. A
        # streamed call that disappears or changes at response.completed must
        # never be executed merely because its arguments.done frame arrived.
        final_tool_calls = terminal_tool_calls
        if pending_tool_calls and not terminal_tool_calls:
            protocol_error = _responses_tool_protocol_error(
                "terminal_function_call_missing",
                event_type=str(raw_done.get("event_type") or "terminal"),
            )
            protocol_error.raw.update(
                {
                    "streamed_count": len(pending_tool_calls),
                    "streamed_call_id_hashes": [
                        _short_sha256(call.id) for call in pending_tool_calls
                    ],
                }
            )
            yield protocol_error
            return
        if terminal_tool_calls and pending_tool_calls:
            streamed_shape = [
                (call.id, call.native_type, call.native_namespace or "functions", call.name, _json_fingerprint(call.arguments))
                for call in pending_tool_calls
            ]
            terminal_shape = [
                (call.id, call.native_type, call.native_namespace or "functions", call.name, _json_fingerprint(call.arguments))
                for call in terminal_tool_calls
            ]
            if streamed_shape != terminal_shape:
                protocol_error = _responses_tool_protocol_error(
                    "terminal_function_call_mismatch",
                    event_type=str(raw_done.get("event_type") or "terminal"),
                )
                protocol_error.raw.update(
                    {
                        "streamed_count": len(pending_tool_calls),
                        "terminal_count": len(terminal_tool_calls),
                        "streamed_call_id_hashes": [
                            _short_sha256(call.id) for call in pending_tool_calls
                        ],
                        "terminal_call_id_hashes": [
                            _short_sha256(call.id) for call in terminal_tool_calls
                        ],
                    }
                )
                yield protocol_error
                return
        if final_tool_calls:
            yield StreamEvent(
                type=StreamEventType.TOOL_CALL,
                tool_calls=final_tool_calls,
            )

        if websocket_request is not None and websocket_request.response:
            output = websocket_request.response.get("output")
            # SSE-compatible gateways may omit terminal message items after
            # streaming their text. Such a response can finish the turn, but
            # cannot certify the server-side prefix for previous_response_id.
            websocket_request.info["response_items_complete"] = isinstance(output, list) and (
                websocket_request.drain_sent or full_text == "".join(
                    _responses_message_text_from_item(item)
                    for item in output if _get_attr_or_item(item, "type", "") == "message"
                )
            )
        raw_done["request_summary"] = await asyncio.to_thread(
            build_responses_request_summary, wire_request_payload or kwargs)
        yield StreamEvent(
            type=StreamEventType.DONE,
            usage=usage,
            finish_reason=finish_reason,
            raw=raw_done,
            provider_items=completed_response_provider_items,
            phase=completed_response_message_phase,
            end_turn=completed_response_end_turn,
            response_id=response_id,
        )

    async def _simple_responses_api(
        self,
        messages: list[LLMMessage],
        *,
        max_tokens: int | None = None,
        context: LLMSideCallContext | None = None,
    ) -> str:
        """Collect one standalone Responses stream through response.completed."""
        instructions, input_messages = _split_responses_instructions(messages)

        side_options = context.options if context is not None else None
        explicit_side_model = str(side_options.model_override or "").strip() if side_options is not None else ""
        model = (
            explicit_side_model
            if explicit_side_model
            else (
                self.small_fast_model_id()
                if side_options is not None and side_options.use_small_fast_model
                else self._settings.model
            )
        )
        if not explicit_side_model and self._settings.provider == "gcp" and side_options is not None and side_options.operation == "memory_phase1_extraction":
            model = "gpt-6-luna"
        api_input = self._build_responses_input(input_messages, model=model)
        client_metadata = _responses_side_client_metadata(side_options,
            include_internal=_responses_include_internal_metadata(self._settings, self._responses_url()))
        prompt_cache_enabled = side_options is None or side_options.enable_prompt_cache
        prompt_cache_key = (
            self._model_prompt_cache_key(_responses_prompt_cache_key(client_metadata), model=model) if prompt_cache_enabled else ""
        )
        responses_tools: list[dict[str, Any]] = []
        kwargs: dict[str, Any] = {
            "model": model,
            "input": api_input,
            "stream": True,
            "store": False,
        }
        if side_options is not None and side_options.output_schema is not None:
            kwargs["text"] = {
                "format": {
                    "type": "json_schema",
                    "name": side_options.output_schema_name,
                    "strict": True,
                    "schema": side_options.output_schema,
                }
            }
        if side_options is not None and side_options.hosted_web_search:
            if not self.supports_hosted_web_search():
                raise RuntimeError(
                    "Hosted web search requires the OpenAI Responses API"
                )
            if side_options.web_search_blocked_domains:
                raise ValueError(
                    "OpenAI hosted web search does not support blocked_domains"
                )
            hosted_tool: dict[str, Any] = {
                "type": "web_search",
                "external_web_access": side_options.web_search_external_web_access,
            }
            if side_options.web_search_indexed_web_access is not None:
                hosted_tool["indexed_web_access"] = side_options.web_search_indexed_web_access
            if side_options.web_search_allowed_domains:
                hosted_tool["filters"] = {
                    "allowed_domains": list(side_options.web_search_allowed_domains)
                }
            if side_options.web_search_context_size:
                hosted_tool["search_context_size"] = side_options.web_search_context_size
            if side_options.web_search_user_location:
                hosted_tool["user_location"] = dict(side_options.web_search_user_location)
            if side_options.web_search_content_types:
                hosted_tool["search_content_types"] = list(side_options.web_search_content_types)
            responses_tools = [hosted_tool]
        if instructions:
            kwargs["instructions"] = instructions
        resolved_max_output_tokens = _resolved_responses_max_output_tokens(max_tokens)
        if resolved_max_output_tokens is not None:
            kwargs["max_output_tokens"] = resolved_max_output_tokens
        # Codex sends this complete tool-control shape even when no tools are
        # projected. Several Responses-compatible coding gateways require it.
        kwargs["tools"] = responses_tools
        kwargs["tool_choice"] = (
            "required" if side_options is not None and side_options.hosted_web_search else "auto"
        )
        kwargs["parallel_tool_calls"] = self.capabilities.parallel_tool_calls is not False
        kwargs["client_metadata"] = client_metadata
        if prompt_cache_key:
            kwargs["prompt_cache_key"] = prompt_cache_key
        identity_headers = _responses_identity_headers(client_metadata)
        if identity_headers:
            kwargs["extra_headers"] = identity_headers
        if prompt_cache_enabled:
            prompt_cache_retention = _prompt_cache_retention_request(self._settings)
            if prompt_cache_retention:
                kwargs["prompt_cache_retention"] = prompt_cache_retention

        explicitly_off = (
            (side_options is not None and side_options.disable_reasoning)
            or self._reasoning_explicitly_off(model=model)
        )
        if explicitly_off:
            disabled_reasoning = _responses_disabled_reasoning_request(
                self._settings,
                model=model,
            )
            if disabled_reasoning:
                kwargs["reasoning"] = disabled_reasoning
        else:
            reasoning_request = _responses_reasoning_request(
                self._settings,
                model=model,
            )
            if reasoning_request:
                kwargs["reasoning"] = reasoning_request

        self._apply_model_request_options(kwargs, model=model, responses=True,
            disable_reasoning=explicitly_off)
        self._apply_responses_request_prefix(kwargs, model=model)
        side_pool = None
        websocket_options = {}
        if context is not None and self._settings.responses_websocket:
            if self._closed:
                raise RuntimeError("Responses WebSocket adapter is closed")
            # Source creates a ModelClient/ModelClientSession for each detached
            # extraction. Its transport state must not lease the main turn's
            # idle socket or inherit that turn's HTTP fallback.
            side_pool = ResponsesWebSocketPool(policy=self._application_network)
            self._responses_side_pools.add(side_pool)
            websocket_options["websocket_request"] = side_pool.request(None)
        try:
            stream = await self._create_responses_request(
                kwargs,
                metadata=context.request_metadata() if context is not None else None,
                **websocket_options,
            )
            try:
                return await self._collect_simple_responses_stream(
                    stream,
                    model=model,
                    context=context,
                )
            finally:
                await _close_async_iterator(stream)
        except LifecycleStaleError:
            raise
        except Exception as exc:
            logger.error("Responses API simple_chat 失败: %s", _safe_provider_diagnostic_text(exc, limit=len(str(exc))))
            raise
        finally:
            if side_pool is not None:
                context.record["transport"] = dict(websocket_options["websocket_request"].info)
                try:
                    await side_pool.aclose()
                finally:
                    self._responses_side_pools.discard(side_pool)

    async def _collect_simple_responses_stream(
        self,
        stream: Any,
        *,
        model: str,
        context: LLMSideCallContext | None = None,
    ) -> str:
        """Collect text/citations/usage and reject every non-completed terminal."""

        delta_parts: list[str] = []
        done_parts: list[str] = []
        citations: list[dict[str, Any]] = []
        completed_text = ""
        completed_usage: Any = None
        saw_completed = False
        hosted_search = context is not None and context.options.hosted_web_search
        saw_search_result = False

        def add_citations(value: Any) -> None:
            for citation in _extract_url_citations(value):
                if citation not in citations:
                    citations.append(citation)

        def stream_error(event: Any, default: str) -> ResponsesStreamError:
            response_obj = _get_attr_or_item(event, "response", None)
            error = _get_attr_or_item(event, "error", None) or _get_attr_or_item(
                response_obj, "error", None
            ) or event
            stream_headers = getattr(stream, "headers", None) or getattr(
                getattr(stream, "response", None), "headers", None
            )
            return ResponsesStreamError(
                str(_get_attr_or_item(event, "type", "")),
                error,
                fallback=default,
                headers=stream_headers,
            )

        try:
            async for event in stream:
                event_type = str(_get_attr_or_item(event, "type", "") or "")
                incoming_usage = _get_attr_or_item(_get_attr_or_item(event, "response", None), "usage", None)
                if incoming_usage is not None:
                    completed_usage = incoming_usage
                if event_type == "response.output_text.delta":
                    delta = _get_attr_or_item(event, "delta", "")
                    if isinstance(delta, str) and delta:
                        delta_parts.append(delta)
                elif event_type == "response.output_text.done":
                    done_text = _get_attr_or_item(event, "text", "")
                    if isinstance(done_text, str) and done_text:
                        done_parts.append(done_text)
                    add_citations(event)
                elif hosted_search and event_type == "response.web_search_call.completed":
                    saw_search_result = True
                elif event_type == "response.completed":
                    response_obj = _get_attr_or_item(event, "response", None)
                    if not response_obj:
                        raise RuntimeError(
                            "provider_error_type=protocol: Responses API sent "
                            "response.completed without a response object"
                        )
                    direct_text = _get_attr_or_item(response_obj, "output_text", "")
                    if isinstance(direct_text, str) and direct_text:
                        completed_text = direct_text
                    output = _get_attr_or_item(response_obj, "output", []) or []
                    if isinstance(output, list):
                        if not completed_text:
                            completed_text = "".join(
                                _responses_message_text_from_item(item)
                                for item in output
                                if str(_get_attr_or_item(item, "type", "") or "")
                                == "message"
                            )
                        for item in output:
                            if hosted_search and str(_get_attr_or_item(item, "type", "") or "") == "web_search_call":
                                search_status = str(_get_attr_or_item(item, "status", "") or "")
                                if search_status != "completed":
                                    raise RuntimeError(f"Hosted web search did not complete (status={search_status})")
                                saw_search_result = True
                            if str(_get_attr_or_item(item, "type", "") or "") != "message":
                                continue
                            for content in _get_attr_or_item(item, "content", []) or []:
                                add_citations(content)
                    saw_completed = True
                    break
                elif event_type == "response.incomplete":
                    response_obj = _get_attr_or_item(event, "response", None)
                    reason = _response_finish_reason(response_obj) or "unknown"
                    raise RuntimeError(f"Incomplete response returned, reason: {reason}")
                elif event_type == "response.failed":
                    raise stream_error(event, "Responses API response failed")
                elif event_type in {"error", "response.error"}:
                    raise stream_error(event, "Responses API stream error")

            if not saw_completed:
                raise RuntimeError("Responses API stream closed before response.completed")
            if hosted_search and not saw_search_result:
                raise RuntimeError("Hosted web search returned no completed web_search_call")

            # Side calls (compaction/recovery/web/memory) contribute to the same
            # turn/global usage accounting as the main stream.
        finally:
            self.record_non_stream_usage(
                completed_usage,
                provider=str(self._settings.provider or "openai"),
                model_id=model,
                input_includes_cache_read=True,
                context=context,
                model_cost=getattr(self, '_request_model_costs', {}).get(model),
                completed=bool(saw_completed),
            )

        raw_text = completed_text or "".join(delta_parts) or "".join(done_parts)
        preserve_whitespace = bool(context is not None and context.options.preserve_whitespace)
        text = raw_text if preserve_whitespace else raw_text.strip()
        if citations:
            source_lines = ["Sources:"]
            source_lines.extend(
                f"- {citation.get('title') or citation['url']}: {citation['url']}"
                for citation in citations
            )
            text = f"{text}\n\n{chr(10).join(source_lines)}" if preserve_whitespace else f"{text}\n\n{chr(10).join(source_lines)}".strip()
        if not text:
            if hosted_search:
                return "Search completed with no results."
            raise RuntimeError("LLM 返回空内容")
        return text

    def _build_responses_input(
        self, messages: list[LLMMessage], *, model: str | None = None
    ) -> list[dict[str, Any]]:
        """将 LLMMessage 列表转换为 Responses API 的 input 格式。"""
        self.validate_context(messages)
        wire_model = self._settings.model if model is None else model
        input_modalities = self._settings.input_modalities if wire_model == self._settings.model else ()
        if input_modalities and "audio" not in input_modalities:
            request_messages: list[LLMMessage] = []
            for msg in messages:
                updates: dict[str, Any] = {}
                for name in ("native_tool_output", "code_mode_output", "mcp_output", "history_notes_output"):
                    output = getattr(msg, name)
                    if isinstance(output, list) and any(
                        isinstance(part, dict) and part.get("type") == "input_audio" for part in output
                    ):
                        updates[name] = strip_audio_when_unsupported(
                            [{"type": "function_call_output", "output": output}],
                            input_modalities=input_modalities,
                        )[0]["output"]
                request_messages.append(replace(msg, **updates) if updates else msg)
            messages = request_messages
        result: list[dict[str, Any]] = []
        custom_call_names: dict[str, str] = {}
        exec_call_types: dict[str, str] = {}
        search_call_ids: set[str] = set()
        pending_function_ids: set[tuple[str, bool]] = set()
        untyped_search_results: set[str] = set()
        deferred_tool_notes: list[dict[str, Any]] = []
        has_native_window = False

        def track_tool_item(item: dict[str, Any]) -> None:
            if call_id := item.get("call_id"):
                if item.get("type") == "tool_search_call":
                    search_call_ids.add(call_id)
                elif item.get("type") in {"function_call", "custom_tool_call", "local_shell_call"}:
                    custom = item["type"] == "custom_tool_call"
                    if item.get("name") == "exec":
                        exec_call_types[call_id] = item["type"]
                    if custom:
                        custom_call_names[call_id] = item["name"]
                    pending_function_ids.add((call_id, custom))
                elif item.get("type") in {"function_call_output", "custom_tool_call_output"}:
                    pending_function_ids.discard((call_id, item["type"] == "custom_tool_call_output"))

        for msg in messages:
            windows = native_compaction_windows(msg)
            if windows:
                has_native_window = True
                if deferred_tool_notes:
                    result.extend(deferred_tool_notes)
                    deferred_tool_notes.clear()
                for window in windows:
                    result.extend(window["output"])
                    for item in window["output"]:
                        track_tool_item(item)
                continue
            role = str(msg.role or "").strip().lower()
            if role != "tool" and deferred_tool_notes:
                result.extend(deferred_tool_notes)
                deferred_tool_notes.clear()
            if msg.annotated_content is not None:
                result.append(message_response_item(msg, {"role": role, "content": []}))
                continue
            if role == "system":
                continue
            elif role in ("user", "developer") and msg.input_origin == "supplied_history" and msg.provider_items:
                result.extend(deepcopy(msg.provider_items))
            elif role == "developer":
                result.append(message_response_item(msg, {"role": "developer",
                    "content": _message_content_text(msg.content)}))
            elif role == "user":
                if msg.input_origin == "agent" and msg.provider_items:
                    result.extend(deepcopy(msg.provider_items))
                    continue
                text_parts = msg.user_text_parts()
                if msg.images or msg.documents or len(text_parts) > 1:
                    parts: list[dict[str, Any]] = []
                    parts.extend({"type": "input_text", "text": text} for text in text_parts)
                    for img in msg.images:
                        media_type = img.get("media_type") or "image/png"
                        data = img.get("data") or ""
                        if not data:
                            continue
                        parts.append(
                            {
                                "type": "input_image",
                                "image_url": f"data:{media_type};base64,{data}",
                                "detail": img.get("detail") or "auto",
                            }
                        )
                    for doc in msg.documents:
                        media_type = doc.get("media_type") or "application/pdf"
                        data = doc.get("data") or ""
                        if not data:
                            continue
                        parts.append(
                            {
                                "type": "input_file",
                                "filename": doc.get("file_name") or "attachment.pdf",
                                "file_data": f"data:{media_type};base64,{data}",
                            }
                        )
                    result.extend(admitted_response_items(msg,
                        {
                            "role": "user",
                            "content": parts,
                        }
                    ))
                else:
                    result.extend(admitted_response_items(msg,
                        {
                            "role": "user",
                            "content": _message_content_text(msg.content),
                        }
                    ))
            elif role == "assistant":
                provider_items = [
                    dict(item)
                    for item in (msg.provider_items or [])
                    if isinstance(item, dict)
                    and (str(item.get("type") or "") in {"reasoning", "function_call", "tool_search_call", "message", "agent_message"}
                         or (item.get("type") == "tool_search_output" and item.get("execution") == "server")
                         or (self._settings.supports_custom_tools and item.get("type") == "custom_tool_call"))
                ]
                # Codex ContextManager::for_prompt preserves the model's item order.
                # Keep calls interleaved with their messages and reasoning on replay.
                provider_function_call_ids: set[str] = set()
                first_call = len(provider_items)
                for index, item in enumerate(provider_items):
                    kind = item.get("type")
                    if kind == "reasoning":
                        # Repair legacy summaries on the wire copy only.
                        item.setdefault("summary", [])
                    elif kind in {"function_call", "custom_tool_call", "tool_search_call"}:
                        first_call = min(first_call, index)
                        provider_function_call_ids.add(str(item.get("call_id") or item.get("id") or ""))
                        track_tool_item(item)
                assistant_text = _message_content_text(msg.content)
                provider_replaces_scalar = any(
                    item.get("type") == "agent_message"
                    or (item.get("type") == "message" and _responses_message_text_from_item(item))
                    for item in provider_items
                )
                # An empty provider message does not replace scalar transcript
                # text carried alongside it by cold-history reconstruction.
                if assistant_text and not provider_replaces_scalar:
                    assistant_item: dict[str, Any] = {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": assistant_text}],
                    }
                    phase = str(getattr(msg, "phase", "") or "").strip()
                    if phase:
                        assistant_item["phase"] = phase[:40]
                    # Scalar-only histories store the narration preceding the first call.
                    provider_items.insert(first_call, assistant_item)
                result.extend(provider_items)
                if msg.tool_calls:
                    for tc in msg.tool_calls:
                        if tc.id not in provider_function_call_ids:
                            result.append(_responses_function_call_input_item(tc))
                            track_tool_item(result[-1])
            elif role == "tool":
                standalone_items = [
                    deepcopy(item)
                    for item in (msg.provider_items or [])
                    if isinstance(item, dict)
                    and item.get("type") == "function_call_output"
                    and item.get("call_id") is None
                    and str(item.get("name") or "").strip()
                ]
                if standalone_items and not str(msg.tool_call_id or "").strip():
                    result.extend(standalone_items)
                    continue
                # normalize.rs:37–94, 171–233 pairs search results across the full
                # prompt. A later typed result takes precedence over legacy text.
                # A function and a search may share an ID in either order.
                # A later model response may reuse the same name and ID as a completed custom call.
                custom = (msg.tool_call_id, True) in pending_function_ids and (
                    custom_call_names[msg.tool_call_id] == msg.name or not msg.name
                )
                slot = (msg.tool_call_id, custom)
                if (msg.tool_call_id in search_call_ids
                        and (slot not in pending_function_ids or msg.name == "tool_search")
                        and msg.tool_search_output is None
                        and msg.content_kind != "code_mode.notify"):
                    untyped_search_results.add(msg.tool_call_id)
                    continue
                if (msg.content_kind == "history.missing_tool_output" and msg.tool_call_id
                        and insert_missing_tool_output(result, msg.tool_call_id, search=False, custom=custom)):
                    pending_function_ids.discard(slot)
                    continue
                if msg.content_kind == "code_mode.notify":
                    # Codex 49173, code_mode/delegate.rs::CoreTurnHost::notify.
                    # A notification references the originating exec even after its
                    # normal result. It neither consumes nor reopens that result slot.
                    if msg.name == "exec" and self._settings.supports_custom_tools:
                        origin = exec_call_types.get(msg.tool_call_id)
                        if origin is None:
                            # normalize.rs removes orphan outputs after compaction.
                            continue
                        if origin == "custom_tool_call":
                            deferred_tool_notes.append({"type": "custom_tool_call_output",
                                "call_id": msg.tool_call_id, "name": "exec", "output": msg.content})
                            continue
                    deferred_tool_notes.append(_responses_function_call_output_item(msg))
                    continue
                output_item = _responses_function_call_output_item(msg)
                if custom and msg.tool_search_output is None:
                    output_item["type"] = "custom_tool_call_output"
                    output_item.pop("status", None)
                if msg.tool_call_id and (item_id := msg.content_metadata.get("model_item_id")):
                    output_item["id"] = item_id
                track_tool_item(output_item)
                result.append(output_item)

        if deferred_tool_notes:
            result.extend(deferred_tool_notes)
        if untyped_search_results:
            for item in result:
                if item.get("type") == "tool_search_output":
                    untyped_search_results.discard(item.get("call_id"))
            for call_id in untyped_search_results:
                insert_missing_tool_output(result, call_id, search=True)
        from backend.llm.audio_preparation import prepare_response_items

        if has_native_window:
            result = normalize_compacted_tool_pairs(result)
        result = strip_audio_when_unsupported(result, input_modalities=input_modalities)
        result = prepare_response_items(result)
        return prepare_content_item_kinds(result, enabled=self._content_item_kinds_enabled)

    def _responses_tools(self, tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return self._convert_tools_to_responses_format(
            tools, supports_custom_tools=self._settings.supports_custom_tools,
            preserve_order=self._use_responses_lite(self._settings.model),
        )

    def estimate_tool_tokens(self, tools: list[dict[str, Any]] | None) -> int:
        if not tools:
            return 0
        project = self._responses_tools if self._settings.wire_api == "responses" else self._normalize_chat_tools
        return estimate_tool_schema_tokens(project(tools))

    @staticmethod
    def _convert_tools_to_responses_format(
        tools: list[dict[str, Any]],
        *, supports_custom_tools: bool = False,
        preserve_order: bool = False,
    ) -> list[dict[str, Any]]:
        """将 OpenAI function-calling 格式转换为 Responses API 格式。"""
        # RLite's AdditionalTools identity hashes the typed prompt's order.
        # tool_spec.rs preserves that order rather than sorting names again.
        tools = deepcopy(tools) if preserve_order else canonicalize_tool_schemas(tools)
        result = []
        namespaces: dict[str, dict[str, Any]] = {}
        for tool in tools:
            func = tool.get("function", {})
            if func.get("name") == "tool_search":
                result.append({"type": "tool_search", "execution": "client", "description": func["description"], "parameters": deepcopy(func["parameters"])})
                continue
            namespace = tool.get("_minicode_namespace")
            destination = result
            if namespace is not None and not namespace.get("top_level"):
                from backend.tools.base import default_namespace_description

                ns_name = str(namespace["name"])
                ns_desc = str(namespace.get("description") or "")
                resolved_ns_desc = (
                    ns_desc if ns_desc.strip() or namespace.get("description_fallback") is False
                    else default_namespace_description(ns_name)
                )
                if ns_name not in namespaces:
                    entry = {"type": "namespace", "name": ns_name,
                        "description": resolved_ns_desc, "tools": []}
                    namespaces[ns_name] = entry
                    result.append(entry)
                elif ns_desc.strip() and not str(namespaces[ns_name].get("description") or "").strip():
                    namespaces[ns_name]["description"] = ns_desc
                destination = namespaces[ns_name]["tools"]
            model_name = namespace["tool_name"] if namespace is not None else func["name"]
            if supports_custom_tools and "_minicode_freeform" in tool:
                native = tool["_minicode_freeform"]
                destination.append({"type": "custom", "name": model_name,
                               "description": native["description"], "format": native["format"]})
                continue
            strict = bool(func.get("strict", False))
            parameters = func.get("parameters", {})
            if strict:
                # pi: strict tools need required-all + null-wrap or OpenAI
                # rejects every request; fall back to non-strict when the
                # schema cannot be expressed in the strict subset.
                strict_parameters = strict_schema_for_openai(func.get("parameters", {}))
                if strict_parameters is not None:
                    parameters = strict_parameters
                else:
                    strict = False
            destination.append(
                {
                    "type": "function",
                    "name": model_name,
                    "description": func.get("description", ""),
                    "parameters": parameters,
                    "strict": strict,
                }
            )
        return result

    @staticmethod
    def _normalize_chat_tools(
        tools: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        tools = canonicalize_tool_schemas(tools)
        normalized_tools: list[dict[str, Any]] = []
        for tool in tools:
            normalized_tool = dict(tool)
            normalized_tool.pop("_minicode_freeform", None)
            normalized_tool.pop("_minicode_output_schema", None)
            normalized_tool.pop("_minicode_namespace", None)
            function_def = dict(normalized_tool.get("function", {}))
            # Preserve the tool's strict flag so OpenAI structured outputs are
            # requested for tools that declare strict=True (matching cc's
            # behavior), converting the schema to the strict subset like pi's
            # makeStrictJsonSchema. A schema that cannot be expressed strictly
            # falls back to non-strict instead of a deterministic 400.
            strict = bool(function_def.get("strict", False))
            parameters = function_def.get("parameters", {})
            if strict:
                strict_parameters = strict_schema_for_openai(
                    function_def.get("parameters", {})
                )
                if strict_parameters is not None:
                    parameters = strict_parameters
                else:
                    strict = False
            function_def["strict"] = strict
            function_def["parameters"] = parameters
            normalized_tool["function"] = function_def
            normalized_tools.append(normalized_tool)
        return normalized_tools

    def _chat_completions_url(self) -> str:
        base_url = _normalized_openai_base_url(self._settings.base_url)
        return self._append_query_params(f"{base_url}/chat/completions")

    def _chat_headers(self) -> dict[str, str]:
        headers = self._openai_transport_headers()
        headers.update(self._default_headers)
        return headers

    async def _chat_http_raise_for_status(self, response: httpx.Response) -> None:
        if response.status_code < 400:
            return
        await response.aread()
        response.raise_for_status()

    async def _emit_chat_http_stream_events(
        self,
        payload: dict[str, Any],
        *,
        metadata: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        if self._http_client is None:
            raise RuntimeError("Chat HTTP client is not initialized")

        accumulator = _ToolCallAccumulator()
        usage: UsageInfo | None = None
        provider_timeline: list[dict[str, Any]] = []
        raw_done: dict[str, Any] = {
            "provider": "openai_chat_completions",
            "model": self._settings.model,
            "request_summary": {},
            "safety": _provider_trace_safety(),
            "provider_timeline": provider_timeline,
        }
        finish_reason = ""
        saw_terminal_event = False
        tool_prefetch_emitted = False
        content_sanitizer = ThinkingStreamSanitizer(hide_memory_citations=False)
        chat_reasoning_parts: list[str] = []
        chat_reasoning_field = ""
        response_id = ""
        stream_started_at = time.monotonic()
        first_sse_at: float | None = None
        previous_sse_at: float | None = None
        max_sse_gap_ms = 0.0
        sse_event_count = 0
        content_delta_count = 0

        sent_payload, headers = await self._prepare_http_request(
            payload,
            metadata=metadata,
            base_headers=self._chat_headers(),
        )
        payload_messages = (
            sent_payload.get("messages")
            if isinstance(sent_payload.get("messages"), list)
            else []
        )
        payload_tools = sent_payload.get("tools")
        payload_metadata = sent_payload.get("metadata")
        request_summary = {}
        raw_done["request_summary"] = request_summary
        raw_done["model"] = str(sent_payload.get("model") or self._settings.model)

        async def capture_request_summary():
            if not request_summary:
                request_summary.update(await asyncio.to_thread(_safe_request_summary,
                    model=raw_done["model"], wire_api="chat",
                    instructions=_instruction_text_from_chat_payload(payload_messages),
                    tools=payload_tools if isinstance(payload_tools, list) else [],
                    request_metadata=payload_metadata if isinstance(payload_metadata, dict) else {},
                    input_items=_chat_payload_input_items(payload_messages), request_params=sent_payload))

        async with _openai_http_stream(
            self._http_client,
            "POST",
            self._chat_completions_url(),
            headers=headers,
            json_payload=sent_payload,
        ) as response:
            await emit_provider_lifecycle_response(
                metadata,
                response.status_code,
                getattr(response, "headers", {}),
            )
            if response.status_code >= 400:
                await capture_request_summary()
            await self._chat_http_raise_for_status(response)

            malformed_budget = SSEMalformedBudget()
            async for raw_payload in iter_sse_data(response):
                now = time.monotonic()
                if first_sse_at is None:
                    first_sse_at = now
                if previous_sse_at is not None:
                    max_sse_gap_ms = max(max_sse_gap_ms, (now - previous_sse_at) * 1000)
                previous_sse_at = now
                sse_event_count += 1
                line = raw_payload.strip()
                if not line:
                    continue
                if line == "[DONE]":
                    saw_terminal_event = True
                    _append_provider_timeline(provider_timeline, "chat.done")
                    break

                try:
                    chunk = json.loads(line)
                except json.JSONDecodeError:
                    malformed_budget.reject(line)
                    logger.debug(
                        "Ignoring malformed chat stream event (%d chars)",
                        len(line),
                    )
                    continue
                if not isinstance(chunk, dict):
                    raise ValueError("provider_error_type=protocol: Chat stream event must be an object")
                malformed_budget.accept()

                response_id = str(chunk.get("id") or response_id)

                usage_obj = chunk.get("usage")
                raw_text_delta = _raw_text_delta_metadata(
                    "openai_chat_completions", usage_obj=usage_obj,
                )
                if usage_obj is not None:
                    usage = usage_info_from_openai(usage_obj)
                    raw_done["usage"] = _raw_usage_metadata(usage_obj)
                    _append_provider_timeline(provider_timeline, "chat.usage", usage_present=True)
                    yield StreamEvent(
                        type=StreamEventType.USAGE,
                        usage=usage,
                        raw={"provider": "openai_chat_completions", "model": raw_done["model"], "usage": raw_done["usage"]},
                    )
                error_payload = chunk.get("error")
                if error_payload is not None:
                    await capture_request_summary()
                    # Classify like the Responses path does. Emitting a bare
                    # message left provider_stream_error_event with nothing to
                    # read, so an auth failure streamed over HTTP 200 was
                    # classified "network" and replayed the full retry ladder.
                    # A gateway may send a string here, not only an object.
                    message, error_raw = _responses_error_event_raw(
                        "error",
                        error_payload,
                        fallback="Chat completion stream failed",
                        provider="openai_chat_completions",
                    )
                    yield StreamEvent(
                        type=StreamEventType.ERROR,
                        content=f"Chat completion stream failed: {message}",
                        raw=error_raw,
                    )
                    return

                choices = chunk.get("choices") or []
                if not choices:
                    continue
                choice = choices[0] or {}
                delta = choice.get("delta") or {}

                reasoning_content = ""
                reasoning_field = ""
                for candidate_field in (
                    "reasoning_content",
                    "reasoning",
                    "reasoning_text",
                ):
                    candidate = delta.get(candidate_field)
                    if isinstance(candidate, str) and candidate:
                        reasoning_content = candidate
                        reasoning_field = candidate_field
                        break
                if reasoning_content:
                    chat_reasoning_field = chat_reasoning_field or reasoning_field
                    chat_reasoning_parts.append(reasoning_content)
                    _append_provider_timeline(
                        provider_timeline,
                        "chat.reasoning_content.delta",
                        delta_chars=len(reasoning_content),
                        field=reasoning_field,
                    )
                    # OpenAI-compatible Chat endpoints stream reasoning in
                    # provider-specific delta fields. Project the delta at the
                    # same boundary as Responses/Anthropic thinking events;
                    # the accumulated provider item below is still retained
                    # for wire replay of the completed assistant message.
                    yield StreamEvent(
                        type=StreamEventType.THINKING_CHUNK,
                        content=reasoning_content,
                        raw={
                            "provider_reasoning_type": reasoning_field,
                        },
                        content_kind="thinking",
                    )

                content = delta.get("content")
                if content:
                    content_delta_count += 1
                    _append_provider_timeline(
                        provider_timeline,
                        "chat.content.delta",
                        delta_chars=len(str(content)),
                    )
                    visible = content_sanitizer.feed(str(content))
                    if visible:
                        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=visible, raw=raw_text_delta)

                tool_call_deltas = delta.get("tool_calls") or []
                if tool_call_deltas:
                    # Release a partial delimiter before a tool boundary. A tool
                    # delta is a hard provider boundary: release that suffix
                    # before any tool event, otherwise the loop seals a visibly
                    # truncated narration and the held characters arrive late.
                    visible = content_sanitizer.finish()
                    if visible:
                        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=visible, raw=raw_text_delta)

                for tool_call in tool_call_deltas:
                    idx = int(tool_call.get("index") or 0)
                    should_start, _key, slot = accumulator.feed(tool_call, idx)
                    _append_provider_timeline(
                        provider_timeline,
                        "chat.tool_call.delta",
                        index=idx,
                        call_id=slot.id,
                        name=slot.name,
                        arguments_chars=slot.argument_chars,
                    )
                    if should_start:
                        yield StreamEvent(
                            type=StreamEventType.TOOL_CALL_START,
                            tool_call_start=ToolCallStartEvent(
                                id=slot.id,
                                name=slot.name,
                                index=idx,
                            ),
                        )
                    elif (
                        slot.start_emitted
                        and slot.pending_delta_chars >= _DELTA_DEBOUNCE_BYTES
                    ):
                        slot.pending_delta_chars = 0
                        yield StreamEvent(
                            type=StreamEventType.TOOL_CALL_DELTA,
                            tool_call_delta=ToolCallDeltaEvent(
                                id=slot.id,
                                partial_arguments=slot.arguments,
                            ),
                        )

                # NOTE: do not break here. With stream_options.include_usage the
                # gateway sends the token counts in a trailing chunk (choices: [])
                # AFTER the finish_reason chunk. Breaking on finish_reason would
                # drop it and leave usage at zero. The loop ends on [DONE] / EOF.
                if choice.get("finish_reason"):
                    finish_reason = str(choice.get("finish_reason") or "")
                    raw_done["finish_reason"] = finish_reason
                    _append_provider_timeline(
                        provider_timeline,
                        "chat.finish",
                        finish_reason=finish_reason,
                    )
                    if not tool_prefetch_emitted and finish_reason == "tool_calls":
                        visible = content_sanitizer.finish()
                        if visible:
                            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=visible, raw=raw_text_delta)
                        # Never prefetch an incomplete batch: the guard after
                        # the loop fails the turn instead of letting half of
                        # what the model asked for reach the executor.
                        prefetch_calls = accumulator.finalize()
                        prefetch_event = (
                            None
                            if accumulator.dropped_incomplete
                            else _prefetch_tool_call_event(prefetch_calls)
                        )
                        if prefetch_event is not None:
                            prefetch_event.tool_calls_committed = True
                            yield prefetch_event
                            tool_prefetch_emitted = True
                    continue

        await capture_request_summary()
        if not saw_terminal_event and finish_reason:
            # Some OpenAI-compatible gateways close the SSE response after a
            # valid finish_reason without emitting the optional [DONE] sentinel.
            # The semantic completion marker is sufficient; treating this as a
            # failed stream discards valid text/tool calls and triggers retries.
            saw_terminal_event = True
            raw_done["terminal_fallback"] = "eof_after_finish_reason"
            _append_provider_timeline(
                provider_timeline,
                "chat.eof_after_finish",
                finish_reason=finish_reason,
            )

        if not saw_terminal_event:
            yield StreamEvent(
                type=StreamEventType.ERROR,
                content="Chat completion stream ended before [DONE].",
                raw={
                    "provider": "openai_chat_completions",
                    "event_type": "eof_without_terminal",
                    "provider_error_type": "network",
                    "provider_error_code": "eof_without_terminal",
                    "request_summary": request_summary or {},
                    "safety": _provider_trace_safety(),
                    "provider_timeline": provider_timeline,
                },
            )
            return

        logger.info(
            "Chat SSE stream summary provider_host=%s model=%s events=%d content_deltas=%d "
            "first_chunk_ms=%s total_ms=%.1f max_gap_ms=%.1f",
            _provider_host(str(self._settings.base_url)),
            self._settings.model,
            sse_event_count,
            content_delta_count,
            ""
            if first_sse_at is None
            else f"{(first_sse_at - stream_started_at) * 1000:.1f}",
            (time.monotonic() - stream_started_at) * 1000,
            max_sse_gap_ms,
        )

        visible = content_sanitizer.finish()
        if visible:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=visible)

        tool_call_events = accumulator.finalize()
        incomplete_error = _chat_incomplete_tool_call_error(
            accumulator.dropped_incomplete,
            tool_call_count=len(tool_call_events),
            finish_reason=finish_reason,
            request_summary=request_summary or {},
        )
        if incomplete_error is not None:
            yield incomplete_error
            return
        protocol_error = _chat_tool_protocol_error(
            finish_reason,
            tool_call_events,
        )
        if protocol_error:
            yield StreamEvent(
                type=StreamEventType.ERROR,
                content=protocol_error,
                raw={
                    "provider": "openai_chat_completions",
                    "event_type": "tool_finish_reason_mismatch",
                    "finish_reason": finish_reason,
                    "tool_call_count": len(tool_call_events),
                    "provider_error_type": "protocol",
                    "error_type": "api",
                    "request_summary": request_summary or {},
                    "safety": _provider_trace_safety(),
                },
            )
            return
        if tool_call_events:
            yield StreamEvent(
                type=StreamEventType.TOOL_CALL, tool_calls=tool_call_events
            )

        provider_items = []
        if chat_reasoning_parts:
            provider_items.append(
                {
                    "type": "chat_reasoning",
                    "field": chat_reasoning_field or "reasoning_content",
                    "content": "".join(chat_reasoning_parts),
                }
            )

        yield StreamEvent(
            type=StreamEventType.DONE,
            usage=usage,
            finish_reason=finish_reason,
            raw=raw_done,
            provider_items=provider_items,
            response_id=response_id,
        )

    async def _stream_chat_completions_http(
        self,
        kwargs: dict[str, Any],
        *,
        metadata: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        payload = _without_unsupported_chat_fields(
            kwargs,
            self._chat_unsupported_fields,
        )
        stream = self._emit_chat_http_stream_events(
            payload, metadata=metadata,
        )
        try:
            async for event in stream:
                yield event
            return
        except LifecycleStaleError:
            raise
        except Exception as exc:
            # MiniCode sends OpenAI's optional chat fields (metadata, store,
            # prompt_cache_key, stream_options) to whatever OpenAI-compatible
            # gateway the user configured. A stricter gateway answers 400
            # "unrecognized argument", which the request build cannot predict.
            # Drop that one field, remember it for this adapter, and retry once:
            # the rejection happens before any SSE data, so no yielded output
            # can be duplicated.
            rejected = _rejected_optional_chat_field(exc, payload)
            if not rejected:
                logger.error(
                    "Chat Completions API request or stream parsing failed: %s", exc
                )
                yield StreamEvent(
                    type=StreamEventType.ERROR,
                    content=_adapter_error_content("LLM API call failed", exc),
                    raw=_adapter_error_raw(exc, "openai_chat_completions"),
                )
                return
            self._chat_unsupported_fields.add(rejected)
            logger.info(
                "Chat gateway rejected optional field %r; retrying without it", rejected
            )
        finally:
            await _close_async_iterator(stream)

        retry_payload = _without_unsupported_chat_fields(
            kwargs,
            self._chat_unsupported_fields,
        )
        stream = self._emit_chat_http_stream_events(
            retry_payload, metadata=metadata,
        )
        try:
            async for event in stream:
                yield event
        except LifecycleStaleError:
            raise
        except Exception as exc:
            logger.error(
                "Chat Completions API request or stream parsing failed: %s", exc
            )
            yield StreamEvent(
                type=StreamEventType.ERROR,
                content=_adapter_error_content("LLM API call failed", exc),
                raw=_adapter_error_raw(exc, "openai_chat_completions"),
            )
        finally:
            await _close_async_iterator(stream)

    # ══════════════════════════════════════════════════════════════
    #  Chat Completions API 实现（wire_api="chat"）
    # ══════════════════════════════════════════════════════════════

    async def _stream_chat_completions(
        self,
        messages: list[LLMMessage],
        tools: list[dict[str, Any]] | None = None,
        metadata: dict[str, Any] | None = None,
        *,
        context: LLMSideCallContext | None = None,
        max_tokens: int | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """使用 Chat Completions API 流式调用。"""
        openai_messages = _openai_chat_messages(messages)
        request_metadata = sanitize_llm_request_metadata(metadata)
        side_options = context.options if context is not None else None
        explicit_side_model = str(side_options.model_override or "").strip() if side_options is not None else ""
        model = (
            explicit_side_model
            if explicit_side_model
            else (
                self.small_fast_model_id()
                if side_options is not None and side_options.use_small_fast_model
                else self._settings.model
            )
        )
        prompt_cache_enabled = side_options is None or side_options.enable_prompt_cache
        cache_identity = (
            _responses_side_client_metadata(side_options)
            if side_options is not None
            else _responses_client_metadata(request_metadata)
        )
        prompt_cache_key = (
            self._model_prompt_cache_key(_responses_prompt_cache_key(cache_identity), model=model) if prompt_cache_enabled else ""
        )
        requested_max_tokens = (
            max_tokens
            if max_tokens is not None
            else side_options.max_tokens
            if side_options is not None
            else None
        )

        kwargs: dict[str, Any] = {
            "model": model,
            "messages": openai_messages,
            "stream": True,
            # Ask the gateway to emit a trailing usage-only chunk (choices: [],
            # usage: {...}) after generation. Without this the Chat Completions
            # wire API sends no token counts at all and usage stays at zero.
            "stream_options": {"include_usage": True},
        }
        if prompt_cache_key:
            kwargs["prompt_cache_key"] = prompt_cache_key
        configured_or_requested_max_tokens = _resolved_chat_max_tokens(
            self._settings,
            model=model,
            requested_max_tokens=requested_max_tokens,
        )
        if configured_or_requested_max_tokens > 0:
            # The local prompt estimator is an admission signal, not the
            # provider's tokenizer. Its overcount can shrink a reasoning
            # model's output allowance to 1024 even while the provider has
            # ample context left. Let an actual context rejection trigger the
            # existing compaction path instead of manufacturing max-output loops.
            kwargs[_chat_max_tokens_field(self._settings, model=model)] = configured_or_requested_max_tokens
        if self._settings.seed is not None:
            kwargs["seed"] = self._settings.seed
        disable_reasoning = (
            (side_options is not None and side_options.disable_reasoning)
            or self._reasoning_explicitly_off(model=model)
        )
        reasoning_effort = _chat_reasoning_effort(
            self._settings,
            model=model,
            disable_reasoning=disable_reasoning,
        )
        if reasoning_effort:
            kwargs["reasoning_effort"] = reasoning_effort
        thinking_control = _chat_thinking_control(
            self._settings,
            model=model,
            disable_reasoning=disable_reasoning,
        )
        if thinking_control is not None:
            kwargs["thinking"] = thinking_control
        self._apply_model_request_options(kwargs, model=model, responses=False,
            disable_reasoning=disable_reasoning,
            allow_final_output_schema=(metadata or {}).get("query_source") != "compact")
        if request_metadata:
            kwargs["metadata"] = request_metadata
            kwargs["store"] = False
        if side_options is not None and side_options.output_schema is not None:
            kwargs["response_format"] = {
                "type": "json_schema",
                "json_schema": {
                    "name": side_options.output_schema_name,
                    "strict": True,
                    "schema": side_options.output_schema,
                },
            }

        if tools:
            kwargs["tools"] = self._normalize_chat_tools(tools)
            kwargs["tool_choice"] = "auto"

        stream = self._stream_chat_completions_http(kwargs, metadata=metadata)
        try:
            async for event in stream:
                yield event
        finally:
            await _close_async_iterator(stream)
        return

    async def _simple_chat_completions(
        self,
        messages: list[LLMMessage],
        *,
        max_tokens: int | None = None,
        context: LLMSideCallContext | None = None,
    ) -> str:
        """Consume the normal Chat Completions stream to its terminal event."""
        side_options = context.options if context is not None else None
        explicit_side_model = str(side_options.model_override or "").strip() if side_options is not None else ""
        model = (
            explicit_side_model
            if explicit_side_model
            else (
                self.small_fast_model_id()
                if side_options is not None and side_options.use_small_fast_model
                else self._settings.model
            )
        )
        text_parts: list[str] = []
        usage: UsageInfo | None = None
        reported_raw_usage: dict[str, Any] | None = None
        saw_done = False
        stream = self._stream_chat_completions(
            messages,
            metadata=context.request_metadata() if context is not None else None,
            context=context,
            max_tokens=max_tokens,
        )
        try:
            async for event in stream:
                if event.usage is not None:
                    usage = event.usage
                    if "usage" in event.raw:
                        reported_raw_usage = event.raw["usage"]
                    model = str(event.raw.get("model") or model)
                if event.type == StreamEventType.TEXT_CHUNK and event.content:
                    text_parts.append(event.content)
                elif event.type == StreamEventType.DONE:
                    usage = event.usage or usage
                    if event.finish_reason.strip().lower() in _RESPONSES_MAX_OUTPUT_REASONS:
                        raise RuntimeError(
                            f"Incomplete Chat completion returned, reason: {event.finish_reason}"
                        )
                    saw_done = True
                elif event.type == StreamEventType.ERROR:
                    failure = RuntimeError(event.content or "Chat completion stream failed")
                    for key in (
                        "status_code",
                        "retry_after_seconds",
                        "retry_after_source",
                        "provider_error_type",
                        "provider_error_code",
                        "provider_error_schema_type",
                    ):
                        value = event.raw.get(key)
                        if value is not None:
                            setattr(failure, key, value)
                    raise failure

            if not saw_done:
                raise RuntimeError("Chat completion stream ended before DONE")
        finally:
            await _close_async_iterator(stream)
            self.record_non_stream_usage(
                usage,
                provider=str(self._settings.provider or "openai"),
                model_id=model,
                input_includes_cache_read=True,
                context=context,
                raw_usage=reported_raw_usage,
                model_cost=getattr(self, '_request_model_costs', {}).get(model),
                completed=bool(saw_done),
            )

        raw_text = "".join(text_parts)
        text = raw_text if (side_options is not None and side_options.preserve_whitespace) else raw_text.strip()
        if text:
            return text
        raise RuntimeError("LLM 返回空内容")
