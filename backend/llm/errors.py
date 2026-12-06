"""Shared LLM error classification helpers."""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from enum import StrEnum
from typing import Any


_AUTH_KEYWORDS = (
    "invalid api key",
    "incorrect api key",
    "api key is invalid",
    "unauthorized",
    "authentication",
    "auth_error",
)

_BILLING_KEYWORDS = (
    "payment required",
    "insufficient balance",
    "insufficient_balance",
    "insufficient quota",
    "insufficient_quota",
    "quota exceeded",
    "billing",
    "payment",
)

_CONTENT_FILTER_KEYWORDS = (
    "content exists risk",
    "content_filter",
)

_BLOCKED_KEYWORDS = (
    "your request was blocked",
    "request was blocked",
    "blocked by",
    "waf",
    "cf-ray",
    "cloudflare",
    "forbidden",
)

_MODEL_KEYWORDS = (
    "model_not_found",
    "model not found",
    "invalid_model",
    "invalid model",
    "unknown model",
    "model does not exist",
    "model doesn't exist",
    "no such model",
    "model is not found",
)

_UNSUPPORTED_CAPABILITY_KEYWORDS = (
    "no endpoints found that support image input",
    "does not support image input",
    "doesn't support image input",
    "image input is not supported",
    "image inputs are not supported",
    "unsupported image input",
)

_NETWORK_KEYWORDS = (
    "timeout",
    "timed out",
    "temporarily unavailable",
    "internal server error",
    "bad gateway",
    "service unavailable",
    "gateway timeout",
    "connection error",
    "server_error",
    "internal_error",
    "server had an error",
    "connection reset",
    "connection refused",
    "connection aborted",
    "connecterror",
    "readtimeout",
    "network",
    # httpx/DeepSeek streaming drops: these are the actual stringified forms
    # of RemoteProtocolError / ConnectError / DNS failures. Without them a
    # transient stream cutoff falls through to `unknown` (non-retryable) and
    # surfaces as a generic "模型调用失败" even for a trivial request.
    "remoteprotocolerror",
    "peer closed connection",
    "server disconnected",
    "incomplete chunked read",
    "all connection attempts failed",
    "getaddrinfo failed",
    "name or service not known",
    "connection closed",
    "stream ended before [done]",
    "ended before [done]",
    "closed before response.completed",
    "ended before a finish reason",
    "ended before message_stop",
    "stream ended without a terminal event",
    "流式响应在完成前中断",
    "eof_without_terminal",
    "readerror",
    "writeerror",
)

_HTTP_STATUS_PATTERN = re.compile(r"(?:\bhttp\s*|\bstatus(?:_code)?\s*[=:]\s*)(\d{3})\b", re.IGNORECASE)


class LLMErrorType(StrEnum):
    """Stable semantic categories emitted with a normalized model failure."""

    API = "api"
    AUTH = "auth"
    BILLING = "billing"
    BLOCKED = "blocked"
    MODEL = "model"
    PROVIDER_CAPABILITY = "provider_capability"
    PROVIDER_PROTOCOL = "provider_protocol"
    MEDIA_SIZE = "media_size"
    PROMPT_TOO_LONG = "prompt_too_long"
    TIMEOUT = "timeout"


class ProviderErrorType(StrEnum):
    """Provider-facing reason used to choose user messaging and recovery."""

    UNKNOWN = "unknown"
    PROTOCOL = "protocol"
    AUTH = "auth"
    BILLING = "billing"
    CONTENT_FILTER = "content_filter"
    BLOCKED = "blocked"
    MODEL = "model"
    UNSUPPORTED_CAPABILITY = "unsupported_capability"
    RATE_LIMIT = "rate_limit"
    FLEX_UNAVAILABLE = "flex_unavailable"
    POLICY_CAPACITY_UNAVAILABLE = "policy_capacity_unavailable"
    BUSY = "busy"
    NETWORK = "network"
    APPLICATION_NETWORK = "application_network"
    MEDIA_SIZE = "media_size"
    PROMPT_TOO_LONG = "prompt_too_long"
    PROXY = "proxy"


@dataclass(frozen=True)
class LLMErrorClassification:
    fatal: bool
    retryable: bool
    error_type: LLMErrorType
    provider_error_type: ProviderErrorType = ProviderErrorType.UNKNOWN

    def __post_init__(self) -> None:
        object.__setattr__(self, "error_type", LLMErrorType(self.error_type))
        object.__setattr__(
            self,
            "provider_error_type",
            ProviderErrorType(self.provider_error_type),
        )



# Context-overflow wordings across providers, OpenAI-compatible gateways and
# local servers (llama.cpp, LM Studio, Ollama) that report it only in text.
_CONTEXT_OVERFLOW_PATTERNS = tuple(
    re.compile(pattern)
    for pattern in (
        r"prompt is too long",
        r"prompt too long",
        r"request_too_large",
        r"input is too long for requested model",
        r"exceeds the context window",
        r"exceeds (?:the )?(?:model'?s )?maximum context length",
        r"maximum context length is \d+",
        r"context[_ ]length[_ ]exceeded",
        r"input token count.*exceeds the maximum",
        r"maximum prompt length is \d+",
        r"reduce the length of the messages",
        r"exceeds (?:the )?maximum allowed input length",
        r"is longer than the model'?s context length",
        r"exceeds the limit of \d+",
        r"exceeds the available context size",
        r"greater than the context length",
        r"context window exceeds limit",
        r"exceeded model token limit",
        r"too large for model with \d+ maximum context length",
        r"but the configured context size is",
        r"model_context_window_exceeded",
        r"exceeded (?:max )?context length",
        r"range of input length should be",
        r"too many tokens",
        r"token limit exceeded",
    )
)
# Throttling can mention tokens too ("too many tokens, please wait").
_NOT_CONTEXT_OVERFLOW = ("rate limit", "rate_limit", "too many requests", "throttl")


def is_context_overflow_text(message: str | BaseException | None) -> bool:
    """Whether provider error text reports a prompt larger than the context window."""
    text = _normalize_error_text(message)
    if not text or _contains_any(text, _NOT_CONTEXT_OVERFLOW):
        return False
    return any(pattern.search(text) for pattern in _CONTEXT_OVERFLOW_PATTERNS)

RESPONSES_CONTENT_FILTER_INCOMPLETE_CODE = "response_incomplete_content_filter"
_RATE_LIMIT_MESSAGE_CODES = frozenset({"rate_limit_exceeded", "slow_down"})
_TERMINAL_POLICY_ERROR_CODES = frozenset(
    {
        "content_policy_violation",
        "cyber_policy",
        "bio_policy",
        "misalignment_policy_violation",
        "inference_hook_denied",
        "access_program_not_enabled",
    }
)
_TERMINAL_REQUEST_ERROR_CODES = frozenset(
    {
        "invalid_prompt",
        "invalid_access_program",
        "unsupported_access_program",
        "audio_too_large",
        "audio_too_short",
        "invalid_audio",
        "invalid_audio_data",
        "invalid_audio_format",
        "missing_audio_sample_rate",
    }
)
_QUOTA_TERMINAL_ERROR_CODES = frozenset(
    {
        "insufficient_quota",
        "credit_balance_exhausted",
        "organization_spend_limit_exceeded",
        "project_spend_limit_exceeded",
        "usage_not_included",
        "quota_exceeded",
        "billing_error",
        "usage_limit_reached",
        "budget_reached",
    }
)


def is_responses_content_filter_incomplete_text(
    message: str | BaseException | None,
) -> bool:
    """Whether the failure is specifically a Responses ``response.incomplete`` content_filter."""
    status_codes = _extract_status_codes(message)
    if 400 in status_codes or 403 in status_codes:
        return False
    text = _normalize_error_text(message)
    if not text:
        return False
    return (
        f"provider_error_code={RESPONSES_CONTENT_FILTER_INCOMPLETE_CODE}" in text
        or "incomplete response returned, reason: content_filter" in text
    )


def classify_llm_error(message: str | BaseException | None) -> LLMErrorClassification:
    text = _normalize_error_text(message)
    if "provider_error_type=application_network" in text:
        return LLMErrorClassification(fatal=True, retryable=False, error_type="blocked", provider_error_type="application_network")
    status_codes = _extract_status_codes(message)

    # A provider's structured code is stronger than the transport status.
    # Gateways may use 503 for a configuration/model routing failure; that
    # must remain visible as a fatal model error instead of entering the
    # retry ladder as generic network unavailability.
    structured = _structured_provider_error_signal(message)
    if structured is not None:
        return structured

    # Subscription/workspace exhaustion is terminal even with transport 429.
    if re.search(r"\b(?:workspace_(?:owner|member)_)?usage_limit_reached\b", text):
        return LLMErrorClassification(True, False, "billing", "billing")

    # Structured capacity codes take precedence over generic HTTP 5xx->network
    # classification, matching Codex's api_bridge (503 + capacity code stays a
    # capacity failure that only retries with server Retry-After).
    if (
        "provider_error_code=policy_capacity_unavailable" in text
        or "provider_error_type=policy_capacity_unavailable" in text
        or re.search(r"\bpolicy_capacity_unavailable\b", text)
    ):
        return LLMErrorClassification(
            fatal=False,
            retryable=True,
            error_type="api",
            provider_error_type="policy_capacity_unavailable",
        )
    if "provider_error_code=server_is_overloaded" in text:
        return LLMErrorClassification(
            fatal=False,
            retryable=True,
            error_type="api",
            provider_error_type="busy",
        )

    # Specific Responses `response.incomplete` with `reason="content_filter"`
    # maps to Codex `ApiError::ContentFilter` (bounded retry with safety
    # guidance), distinct from terminal policy denials (400/403/policy codes).
    if is_responses_content_filter_incomplete_text(message):
        return LLMErrorClassification(
            fatal=False,
            retryable=True,
            error_type="blocked",
            provider_error_type="content_filter",
        )

    if re.search(
        r"\b(?:content_policy_violation|cyber_policy|bio_policy|misalignment_policy_violation|inference_hook_denied|access_program_not_enabled)\b",
        text,
    ):
        return LLMErrorClassification(
            fatal=True,
            retryable=False,
            error_type="blocked",
            provider_error_type="blocked",
        )
    if re.search(
        r"\b(?:invalid_prompt|invalid_access_program|unsupported_access_program)\b",
        text,
    ):
        return LLMErrorClassification(
            fatal=True,
            retryable=False,
            error_type="api",
            provider_error_type="blocked",
        )

    if (
        "provider_error_type=protocol" in text
        or "provider_error_code=convert_request_failed" in text
        or "convert_request_failed" in text
        or "tool_schema_invalid" in text
    ):
        return LLMErrorClassification(
            fatal=True,
            retryable=False,
            error_type="provider_protocol",
            provider_error_type="protocol",
        )

    # A structured HTTP server status is authoritative. Gateway-generated
    # 52x pages commonly contain words such as "Cloudflare" or "blocked";
    # treating those pages as policy refusals makes a transient outage fatal.
    # Keep 529's established overloaded/busy meaning and classify every other
    # 5xx response as a retryable provider/network failure.
    if 529 in status_codes:
        return LLMErrorClassification(fatal=False, retryable=True, error_type="api", provider_error_type="busy")
    if any(500 <= code <= 599 for code in status_codes):
        return LLMErrorClassification(fatal=False, retryable=True, error_type="api", provider_error_type="network")

    if "provider_error_type=proxy" in text:
        return LLMErrorClassification(fatal=True, retryable=False, error_type="api", provider_error_type="proxy")
    if "provider_error_type=auth" in text:
        return LLMErrorClassification(fatal=True, retryable=False, error_type="auth", provider_error_type="auth")
    if "provider_error_type=billing" in text:
        return LLMErrorClassification(fatal=True, retryable=False, error_type="billing", provider_error_type="billing")
    if "provider_error_type=content_filter" in text:
        return LLMErrorClassification(fatal=True, retryable=False, error_type="blocked", provider_error_type="content_filter")
    if "provider_error_type=blocked" in text:
        return LLMErrorClassification(fatal=True, retryable=False, error_type="blocked", provider_error_type="blocked")
    if "provider_error_type=model" in text:
        return LLMErrorClassification(fatal=True, retryable=False, error_type="model", provider_error_type="model")
    if "provider_error_type=unsupported_capability" in text:
        return LLMErrorClassification(
            fatal=True,
            retryable=False,
            error_type="provider_capability",
            provider_error_type="unsupported_capability",
        )
    if "provider_error_type=rate_limit" in text:
        return LLMErrorClassification(fatal=False, retryable=True, error_type="api", provider_error_type="rate_limit")
    if "provider_error_type=flex_unavailable" in text:
        return LLMErrorClassification(fatal=True, retryable=False, error_type="api", provider_error_type="flex_unavailable")
    if "provider_error_type=busy" in text:
        return LLMErrorClassification(fatal=False, retryable=True, error_type="api", provider_error_type="busy")
    if "provider_error_type=network" in text:
        return LLMErrorClassification(fatal=False, retryable=True, error_type="api", provider_error_type="network")

    if "flex_unavailable" in text:
        return LLMErrorClassification(
            fatal=True,
            retryable=False,
            error_type="api",
            provider_error_type="flex_unavailable",
        )
    if "budget_reached" in text:
        return LLMErrorClassification(
            fatal=True,
            retryable=False,
            error_type="billing",
            provider_error_type="billing",
        )
    if "websocket_connection_limit_reached" in text:
        return LLMErrorClassification(
            fatal=False,
            retryable=True,
            error_type="api",
            provider_error_type="network",
        )

    if _contains_any(text, _UNSUPPORTED_CAPABILITY_KEYWORDS):
        return LLMErrorClassification(
            fatal=True,
            retryable=False,
            error_type="provider_capability",
            provider_error_type="unsupported_capability",
        )

    # A structured HTTP status is authoritative, for the same reason 5xx is
    # handled above: a gateway's own error page carries words like
    # "Cloudflare", "forbidden" or "billing", so letting the keyword tables
    # decide first turned a genuine 429 into a fatal policy block that the
    # retry ladder skipped entirely.
    if 407 in status_codes:
        return LLMErrorClassification(fatal=True, retryable=False, error_type="api", provider_error_type="proxy")
    if 401 in status_codes:
        return LLMErrorClassification(fatal=True, retryable=False, error_type="auth", provider_error_type="auth")
    if 402 in status_codes:
        return LLMErrorClassification(fatal=True, retryable=False, error_type="billing", provider_error_type="billing")
    if 429 in status_codes:
        return LLMErrorClassification(fatal=False, retryable=True, error_type="api", provider_error_type="rate_limit")
    # Content filtering is the more specific reading of a 403 than a generic
    # policy block, so it keeps its precedence over the numeric rule.
    if _contains_any(text, _CONTENT_FILTER_KEYWORDS):
        return LLMErrorClassification(fatal=True, retryable=False, error_type="blocked", provider_error_type="content_filter")
    if 403 in status_codes:
        return LLMErrorClassification(fatal=True, retryable=False, error_type="blocked", provider_error_type="blocked")
    if (400 in status_codes or 404 in status_codes) and _contains_any(text, _MODEL_KEYWORDS):
        return LLMErrorClassification(fatal=True, retryable=False, error_type="model", provider_error_type="model")
    if any(code in status_codes for code in (408, 409, 425)):
        return LLMErrorClassification(fatal=False, retryable=True, error_type="api", provider_error_type="network")

    # Keyword fallbacks, for providers that surface no usable status code.
    if _contains_any(text, ("proxy authentication required", "proxy auth")):
        return LLMErrorClassification(fatal=True, retryable=False, error_type="api", provider_error_type="proxy")
    if _contains_any(text, _AUTH_KEYWORDS):
        return LLMErrorClassification(fatal=True, retryable=False, error_type="auth", provider_error_type="auth")
    if _contains_any(text, _BILLING_KEYWORDS):
        return LLMErrorClassification(fatal=True, retryable=False, error_type="billing", provider_error_type="billing")
    if _contains_any(text, _BLOCKED_KEYWORDS):
        return LLMErrorClassification(fatal=True, retryable=False, error_type="blocked", provider_error_type="blocked")
    if _contains_any(text, ("rate limit", "rate_limit", "too many requests", "slow_down")):
        return LLMErrorClassification(fatal=False, retryable=True, error_type="api", provider_error_type="rate_limit")
    if _contains_any(
        text,
        (
            "concurrency limit exceeded",
            "overloaded",
            "resourceexhausted",
            "resource exhausted",
        ),
    ):
        return LLMErrorClassification(fatal=False, retryable=True, error_type="api", provider_error_type="busy")
    if _contains_any(text, _NETWORK_KEYWORDS):
        return LLMErrorClassification(fatal=False, retryable=True, error_type="api", provider_error_type="network")

    # Size-class recoveries: media rejections and prompt-too-long should enter the
    # withholding ladder (strip media / emergency compact) rather than generic API fail.
    if _contains_any(
        text,
        (
            "image exceeds",
            "image too large",
            "image dimensions exceed",
            "many-image",
            "media size",
            "media too large",
            "pdf specified was not valid",
        ),
    ) or ("maximum" in text and ("image" in text or "media" in text or "pdf" in text)):
        return LLMErrorClassification(
            fatal=False,
            retryable=True,
            error_type="media_size",
            provider_error_type="media_size",
        )
    if 413 in status_codes or _contains_any(
        text,
        (
            "prompt is too long",
            "prompt too long",
            "context_length",
            "maximum context",
            "context window",
            "exceed context limit",
            "request_too_large",
            "request entity too large",
            "request body too large",
            "payload too large",
            "content too large",
        ),
    ) or is_context_overflow_text(message):
        return LLMErrorClassification(
            fatal=False,
            retryable=True,
            error_type="prompt_too_long",
            provider_error_type="prompt_too_long",
        )

    return LLMErrorClassification(fatal=False, retryable=False, error_type="api", provider_error_type="unknown")


def is_fatal_llm_error(message: str | BaseException | None) -> bool:
    return classify_llm_error(message).fatal


def is_retryable_llm_error(message: str | BaseException | None) -> bool:
    return classify_llm_error(message).retryable


# ── Connect-phase failures ────────────────────────────────────────────────────
#
# "The provider was never reached" is a different failure class from "the stream
# broke": nothing was sent, so replaying the identical request can never be
# poisoned, however long the network stays down. The distinction is a property
# of the transport error, and httpx names it directly — `ConnectError` and
# `ConnectTimeout` cover the connection attempt, while `RemoteProtocolError`
# and the `Read*`/`Write*` family only occur after it succeeded. The SDK wraps
# the original without discarding it, so `_error_chain` still reaches it.
#
# Matching the class matters: the keyword list above can only see the rendered
# type name, so it cannot tell a connect failure from a message that merely
# mentions one.
_CONNECT_PHASE_ERROR_TYPES = frozenset(
    {
        "ConnectError",
        "ConnectTimeout",
        "ConnectionRefusedError",
        "NetworkUnreachableError",
        "NewConnectionError",
        "gaierror",
    }
)

# Failures that prove the request had already left the client. They must never
# be read as connect-phase even when a wrapper carries a connect-ish name.
_IN_FLIGHT_ERROR_TYPES = frozenset(
    {
        "RemoteProtocolError",
        "ReadError",
        "ReadTimeout",
        "WriteError",
        "WriteTimeout",
        "IncompleteReadError",
    }
)


def is_connection_not_established(message: str | BaseException | None) -> bool:
    """Whether this failure happened before the provider was reached.

    The caller uses this to pick the connect-phase retry track, which waits for
    the network instead of spending the request's retry budget.
    """

    names = {
        type(item).__name__
        for item in _error_chain(message)
        if isinstance(item, BaseException)
    }
    if names & _IN_FLIGHT_ERROR_TYPES:
        return False
    return bool(names & _CONNECT_PHASE_ERROR_TYPES)


def llm_error_status_code(message: str | BaseException | None, *, allow_text: bool = True) -> int | None:
    """Return the first HTTP status; projections can require structured evidence."""

    for item in _error_chain(message):
        for value in (
            getattr(item, "status_code", None),
            getattr(getattr(item, "response", None), "status_code", None),
        ):
            try:
                if value is not None:
                    return int(value)
            except (TypeError, ValueError):
                continue
    if not allow_text:
        return None
    codes = sorted(_extract_status_codes(message))
    return codes[0] if codes else None


_RETRY_AFTER_MESSAGE_RE = re.compile(
    r"try again in\s*(\d+(?:\.\d+)?)\s*(ms|seconds?|s)\b",
    re.IGNORECASE,
)


def retry_after_from_message(text: str | None, *, maximum: float = float("inf"), default: float | None = 0.0) -> float | None:
    """Parse the delay a provider states in prose, e.g. ``try again in 11.05s``.

    OpenAI's token/request rate limits carry the reset time only in the error
    message, never in a ``Retry-After`` header.
    """
    match = _RETRY_AFTER_MESSAGE_RE.search(str(text or ""))
    if match is None:
        return default
    value = float(match.group(1))
    if match.group(2).lower() == "ms":
        value /= 1000.0
    return max(0.0, min(value, max(0.0, float(maximum))))


def _parse_retry_after_header_value(
    raw: Any,
    *,
    limit: float = float("inf"),
) -> float | None:
    if raw is None or isinstance(raw, bool):
        return None
    while isinstance(raw, list):
        raw = raw[0] if raw else None
    if raw is None or isinstance(raw, bool):
        return None
    text = str(raw).strip()
    if not text:
        return None
    try:
        seconds = float(text)
    except (TypeError, ValueError):
        try:
            target = parsedate_to_datetime(text)
            if target.tzinfo is None:
                target = target.replace(tzinfo=UTC)
            delay = (target - datetime.now(UTC)).total_seconds()
            if not math.isfinite(delay):
                return None
            return max(0.0, min(delay, limit))
        except (TypeError, ValueError, OverflowError):
            return None
    if not math.isfinite(seconds):
        return None
    return max(0.0, min(seconds, limit))


def retry_after_from_headers(
    headers: Any,
    *,
    maximum: float = float("inf"),
    default: float | None = None,
) -> float | None:
    """Extract an RFC 9110 ``Retry-After`` delay from a header mapping."""
    if headers is None:
        return default
    limit = max(0.0, float(maximum))
    raw = None
    if isinstance(headers, Mapping):
        for key, value in headers.items():
            if isinstance(key, str) and key.lower() == "retry-after":
                raw = value
                break
    else:
        getter = getattr(headers, "get", None)
        if callable(getter):
            try:
                raw = getter("retry-after")
                if raw is None:
                    raw = getter("Retry-After")
            except (AttributeError, TypeError):
                raw = None
    parsed = _parse_retry_after_header_value(raw, limit=limit)
    return parsed if parsed is not None else default


def _item_allows_message_retry_after(item: str | BaseException, details: dict[str, Any]) -> bool:
    """Only rate-limit codes (or HTTP 429) may derive retry delays from prose."""
    code = str(details.get("code") or "").strip().casefold()
    if code:
        return code in _RATE_LIMIT_MESSAGE_CODES
    if isinstance(item, BaseException):
        for attr in ("provider_error_code", "code"):
            attr_code = str(getattr(item, attr, "") or "").strip().casefold()
            if attr_code:
                return attr_code in _RATE_LIMIT_MESSAGE_CODES
        provider_kind = str(getattr(item, "provider_error_type", "") or "").strip().casefold()
        if provider_kind:
            return provider_kind == ProviderErrorType.RATE_LIMIT.value
        status = llm_error_status_code(item, allow_text=False)
        if status is not None:
            return status == 429
    return False


def retry_after_with_source(
    message: str | BaseException | None,
    *,
    maximum: float = float("inf"),
    default: float | None = None,
) -> tuple[float | None, str]:
    """Return ``(delay_seconds, source)`` honoring Codex Retry-After provenance.

    ``source`` is one of ``"header"``, ``"rate_limit_message"``, ``"direct"``,
    or ``""`` when no valid advice is present.
    """
    limit = max(0.0, float(maximum))
    for item in _error_chain(message):
        direct = getattr(item, "retry_after_seconds", None)
        if direct is not None and not isinstance(direct, bool):
            try:
                seconds = float(direct)
                if math.isfinite(seconds):
                    source = str(getattr(item, "retry_after_source", "") or "header").strip() or "header"
                    return max(0.0, min(seconds, limit)), source
            except (TypeError, ValueError):
                pass
        response = getattr(item, "response", None)
        headers = getattr(response, "headers", None)
        if headers is None:
            headers = getattr(item, "headers", None)
        header_delay = retry_after_from_headers(headers, maximum=limit, default=None)
        if header_delay is not None:
            return header_delay, "header"
    for item in _error_chain(message):
        body = _provider_response_body(item) if isinstance(item, BaseException) else str(item or "")
        details = _provider_error_body_details(body)
        if not _item_allows_message_retry_after(item, details):
            continue
        stated = retry_after_from_message(
            details.get("message") or body,
            maximum=limit,
            default=None,
        )
        if stated is not None:
            return stated, "rate_limit_message"
    return default, ""


def retry_after_seconds(
    message: str | BaseException | None,
    *,
    maximum: float = float("inf"),
    default: float | None = 0.0,
) -> float | None:
    """Parse HTTP ``Retry-After`` metadata from an exception chain.

    Both the delay-seconds and HTTP-date forms from RFC 9110 are supported.
    Absence and an expired/zero deadline remain distinct when default=None.
    Prose fallback ("try again in ...") is restricted to rate-limit errors.
    The request owner's existing turn deadline bounds the selected wait.
    """
    delay, _ = retry_after_with_source(message, maximum=maximum, default=default)
    return delay

_PROVIDER_SECRET_TEXT_RE = re.compile(
    r"(?i)"
    r"(?:bearer\s+|(?:api[_ -]?key|authorization)\s*[:=]\s*)[^\s,;]+"
    r"|\bsk(?:-[A-Za-z0-9_-]+|_[A-Za-z0-9_-]+)\b"
)


def _provider_response_body(exc: BaseException) -> str:
    response = getattr(exc, "response", None)
    for owner in (response, exc):
        if owner is None:
            continue
        for attr in ("text", "body", "content"):
            value = getattr(owner, attr, None)
            if value:
                if isinstance(value, bytes):
                    return value.decode("utf-8", errors="replace")
                if isinstance(value, (dict, list)):
                    try:
                        return json.dumps(value, ensure_ascii=False)
                    except (TypeError, ValueError):
                        return str(value)
                return str(value)
    return ""


def _safe_provider_diagnostic_text(value: Any, *, limit: int = 400) -> str:
    """Bound and redact provider text before it enters a trace or UI event."""

    from backend.secret_redaction import redact_secrets

    text = re.sub(r"\s+", " ", str(value or "")).strip()
    if not text:
        return ""
    text = redact_secrets(text)
    text = _PROVIDER_SECRET_TEXT_RE.sub("[redacted]", text)
    return text[: max(1, limit)]


def _provider_error_body_details(body: str) -> dict[str, Any]:
    """Extract only compact, non-body fields from a provider error payload."""

    try:
        payload = json.loads(body) if body else {}
    except (TypeError, ValueError):
        return {}
    if not isinstance(payload, dict):
        return {}
    error_obj = payload.get("error")
    if not isinstance(error_obj, dict):
        error_obj = payload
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
        value = error_obj.get(key)
        if value is None or isinstance(value, (dict, list)):
            continue
        if key == "message":
            value = _safe_provider_diagnostic_text(value)
        elif isinstance(value, str):
            value = _safe_provider_diagnostic_text(value, limit=160)
        details[key] = value
    return details


def _structured_provider_error_signal(
    message: str | BaseException | None,
) -> LLMErrorClassification | None:
    """Classify stable provider error fields without depending on wording."""

    for item in _error_chain(message):
        body = _provider_response_body(item) if isinstance(item, BaseException) else str(item or "")
        details = _provider_error_body_details(body)
        if not details:
            continue
        code = str(details.get("code") or "").strip().casefold()
        schema_type = str(details.get("type") or "").strip().casefold()
        signal = f"{code} {schema_type}"
        if code == "policy_capacity_unavailable":
            return LLMErrorClassification(
                False,
                True,
                "api",
                "policy_capacity_unavailable",
            )
        if code == "server_is_overloaded":
            return LLMErrorClassification(False, True, "api", "busy")
        if code in _TERMINAL_POLICY_ERROR_CODES:
            return LLMErrorClassification(True, False, "blocked", "blocked")
        if code in _TERMINAL_REQUEST_ERROR_CODES:
            return LLMErrorClassification(True, False, "api", "blocked")
        if any(token in signal for token in ("convert_request_failed", "tool_schema_invalid")):
            return LLMErrorClassification(True, False, "provider_protocol", "protocol")
        if any(token in signal for token in ("invalid_api_key", "authentication_error", "unauthorized")):
            return LLMErrorClassification(True, False, "auth", "auth")
        if any(token in signal for token in ("flex_unavailable",)):
            return LLMErrorClassification(True, False, "api", "flex_unavailable")
        if code in _QUOTA_TERMINAL_ERROR_CODES or any(
            token in signal
            for token in (
                "insufficient_quota",
                "credit_balance_exhausted",
                "organization_spend_limit_exceeded",
                "project_spend_limit_exceeded",
                "usage_not_included",
                "quota_exceeded",
                "billing_error",
                "usage_limit_reached",
                "budget_reached",
            )
        ):
            return LLMErrorClassification(True, False, "billing", "billing")
        if any(token in signal for token in ("rate_limit", "rate_limited", "too_many_requests", "slow_down")):
            return LLMErrorClassification(False, True, "api", "rate_limit")
        if any(token in signal for token in ("server_error", "internal_error", "service_unavailable", "websocket_connection_limit_reached")):
            return LLMErrorClassification(False, True, "api", "network")
        if any(token in signal for token in ("model_not_found", "invalid_model")):
            return LLMErrorClassification(True, False, "model", "model")
        if any(token in signal for token in ("content_filter", "safety_filter")):
            return LLMErrorClassification(True, False, "blocked", "content_filter")
        if any(token in signal for token in ("context_length_exceeded", "prompt_too_long")):
            return LLMErrorClassification(False, True, "prompt_too_long", "prompt_too_long")
    return None


def llm_error_raw(exc: BaseException, provider: str) -> dict[str, Any]:
    """Build the normalized ``StreamEvent.raw`` payload for a failed request.

    ``backend/agent/provider_stream_error_event.py`` classifies the failure and
    schedules the retry ladder from ``status_code``, ``provider_error_code``,
    ``provider_error_schema_type`` and ``retry_after_seconds``. Every ERROR
    event that crosses the provider boundary must therefore carry them, so all
    adapters and the shared stream wrapper build the shape here rather than
    each assembling a partial dict of their own.
    """

    classification = classify_llm_error(exc)
    raw: dict[str, Any] = {
        "provider": provider,
        "exception_type": type(exc).__name__,
        "provider_error_type": classification.provider_error_type,
        "error_type": classification.error_type,
    }
    from backend.application_network import ApplicationNetworkDenied
    policy_error = next((error for error in _error_chain(exc) if isinstance(error, ApplicationNetworkDenied)), None)
    if policy_error is not None:
        raw.update(provider_error_code="application_network_" + policy_error.reason,
            provider_error_message=str(policy_error))
    # The exception chain is discarded once this event is emitted, so the
    # connect-phase verdict must travel with it for the retry ladder.
    if is_connection_not_established(exc):
        raw["connect_phase"] = True
    status = llm_error_status_code(exc, allow_text=False)
    if status is not None:
        raw["status_code"] = status
    retry_after, retry_after_source = retry_after_with_source(
        exc,
        default=None,
    )
    if retry_after is not None:
        raw["retry_after_seconds"] = retry_after
        if retry_after_source:
            raw["retry_after_source"] = retry_after_source
    body_details = _provider_error_body_details(_provider_response_body(exc))
    provider_error_code = str(body_details.get("code") or "").strip()
    provider_error_schema_type = str(body_details.get("type") or "").strip()
    provider_error_message = str(body_details.get("message") or "").strip()
    from backend.llm.response_debug_context import (
        extract_response_debug_context_from_exception,
        telemetry_error_summary,
    )

    debug_ctx = extract_response_debug_context_from_exception(exc)
    if not debug_ctx.is_empty():
        debug_dict = debug_ctx.to_dict()
        raw["response_debug_context"] = debug_dict
        for key, value in debug_dict.items():
            raw[key] = value
        if debug_ctx.auth_error_code and not provider_error_code:
            provider_error_code = debug_ctx.auth_error_code
    summary = telemetry_error_summary(exc)
    if summary:
        raw["telemetry_error_summary"] = summary
    if provider_error_code:
        raw["provider_error_code"] = provider_error_code
    if provider_error_schema_type:
        raw["provider_error_schema_type"] = provider_error_schema_type
    if provider_error_message:
        raw["provider_error_message"] = provider_error_message
    return raw


def _contains_any(text: str, keywords: tuple[str, ...]) -> bool:
    return any(keyword in text for keyword in keywords)


def _normalize_error_text(message: str | BaseException | None) -> str:
    if message is None:
        return ""
    return " ".join(_error_text_fragments(message)).lower()


def _extract_status_codes(message: str | BaseException | None) -> set[int]:
    codes: set[int] = set()
    for item in _error_chain(message):
        for value in (
            getattr(item, "status_code", None),
            getattr(getattr(item, "response", None), "status_code", None),
        ):
            try:
                if value is not None:
                    codes.add(int(value))
            except (TypeError, ValueError):
                continue
        for match in _HTTP_STATUS_PATTERN.finditer(str(item)):
            codes.add(int(match.group(1)))
    return codes


def _error_chain(message: str | BaseException | None) -> list[str | BaseException]:
    if message is None:
        return []
    if not isinstance(message, BaseException):
        return [message]
    chain: list[str | BaseException] = []
    seen: set[int] = set()
    current: BaseException | None = message
    while current is not None and id(current) not in seen:
        chain.append(current)
        seen.add(id(current))
        current = current.__cause__ or current.__context__
    return chain


def _error_text_fragments(message: str | BaseException | None) -> list[str]:
    fragments: list[str] = []
    for item in _error_chain(message):
        _append_text(fragments, str(item))
        if not isinstance(item, BaseException):
            continue
        _append_text(fragments, type(item).__name__)
        for attr in ("status_code", "code", "type", "message", "body",
                     "provider_error_code", "provider_error_schema_type", "provider_error_type"):
            _append_text(fragments, _stringify(getattr(item, attr, None)))
        response = getattr(item, "response", None)
        if response is None:
            continue
        _append_text(fragments, _stringify(getattr(response, "status_code", None)))
        body = _response_body_text(response)
        _append_text(fragments, body)
        fragments.extend(_json_fragments(body))
    return fragments


def _append_text(fragments: list[str], value: str) -> None:
    text = value.strip()
    if text:
        fragments.append(text)


def _stringify(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    if isinstance(value, (dict, list)):
        try:
            return json.dumps(value, ensure_ascii=False)
        except (TypeError, ValueError):
            return str(value)
    return str(value)


def _response_body_text(response: Any) -> str:
    text = getattr(response, "text", None)
    if text:
        return _stringify(text)
    content = getattr(response, "content", None)
    if content:
        return _stringify(content)
    return ""


def _json_fragments(text: str) -> list[str]:
    if not text:
        return []
    try:
        data = json.loads(text)
    except (TypeError, ValueError):
        return []
    out: list[str] = []
    _flatten_json(data, out)
    return out


def _flatten_json(value: Any, out: list[str]) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            _append_text(out, str(key))
            _flatten_json(item, out)
    elif isinstance(value, list):
        for item in value:
            _flatten_json(item, out)
    else:
        _append_text(out, _stringify(value))


def sanitize_llm_error_message(
    message: str | BaseException | None,
    classification: LLMErrorClassification | None = None,
    *,
    include_provider_details: bool = True,
    provider_error_message: str = "",
    status_code: int | None = None,
) -> str:
    """Return user-facing model error text without leaking provider internals."""
    kind = (classification or classify_llm_error(message)).provider_error_type
    # This message has already been bounded and redacted at the provider
    # boundary. Source retains the actual reason for an ordinary bad request.
    if kind == "unknown" and status_code == 400 and provider_error_message:
        return f"模型请求被拒绝（HTTP 400）：{provider_error_message}"
    suffix = _safe_provider_error_suffix(message, kind) if include_provider_details else ""
    if kind == "policy_capacity_unavailable":
        return "策略受限路由当前容量不可用，请稍后重试或切换模型。" + suffix
    if kind in {"busy", "rate_limit"}:
        return "\u6a21\u578b\u6682\u65f6\u7e41\u5fd9\u6216\u8fbe\u5230\u5e76\u53d1\u9650\u5236\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\u6216\u5207\u6362\u6a21\u578b\u3002" + suffix
    if kind == "auth":
        return "\u6a21\u578b\u9274\u6743\u5931\u8d25\uff0c\u8bf7\u68c0\u67e5 API Key \u548c\u6a21\u578b\u8bbe\u7f6e\u3002" + suffix
    if kind == "billing":
        return "\u6a21\u578b\u670d\u52a1\u989d\u5ea6\u6216\u8ba1\u8d39\u4e0d\u53ef\u7528\uff0c\u8bf7\u68c0\u67e5\u8d26\u6237\u72b6\u6001\u3002" + suffix
    if kind == "content_filter":
        return "\u6a21\u578b\u670d\u52a1\u5546\u56e0\u5185\u5bb9\u5b89\u5168\u7b56\u7565\u62d2\u7edd\u4e86\u672c\u6b21\u8bf7\u6c42\u3002\u8bf7\u7f16\u8f91\u4e0a\u4e00\u6761\u6d88\u606f\u6216\u65b0\u5efa\u4f1a\u8bdd\u540e\u91cd\u8bd5\uff1b\u8054\u7f51\u67e5\u8be2\u65f6\u53ef\u7f29\u5c0f\u8303\u56f4\u6216\u66f4\u6362\u6765\u6e90\uff0c\u53cd\u590d\u53d1\u751f\u65f6\u53ef\u624b\u52a8\u5207\u6362\u6a21\u578b\u3002" + suffix
    if kind == "blocked":
        return "\u6a21\u578b\u8bf7\u6c42\u88ab\u670d\u52a1\u5546\u6216\u7f51\u5173\u62e6\u622a\uff0c\u8bf7\u68c0\u67e5\u6a21\u578b\u3001Base URL\u3001\u7f51\u5173\u89c4\u5219\u6216\u8bf7\u6c42\u5185\u5bb9\u3002" + suffix
    if kind == "proxy":
        return "\u8054\u7f51\u8bf7\u6c42\u5931\u8d25\uff1a\u4ee3\u7406\u8ba4\u8bc1\u5931\u8d25\uff08407 Proxy Authentication Required\uff09\u3002\u8bf7\u68c0\u67e5 HTTP_PROXY / HTTPS_PROXY \u6216\u4ee3\u7406\u8ba4\u8bc1\u4fe1\u606f\u3002" + suffix
    if kind == "model":
        return "\u6a21\u578b\u540d\u6216\u6a21\u578b\u914d\u7f6e\u65e0\u6548\uff0c\u8bf7\u68c0\u67e5 provider\u3001Base URL \u548c model \u8bbe\u7f6e\u3002" + suffix
    if kind == "unsupported_capability":
        return "\u5f53\u524d\u6a21\u578b\u4e0d\u652f\u6301\u56fe\u7247\u8f93\u5165\uff0c\u8bf7\u5207\u6362\u5230\u652f\u6301\u89c6\u89c9\u8f93\u5165\u7684\u6a21\u578b\u3002" + suffix
    if kind == "protocol":
        if "protocol_error_code=duplicate_tool_call_id" in _normalize_error_text(message):
            # The provider reused a tool-call id inside one response. MiniCode
            # refused the response rather than execute a misattributed call;
            # this is not a request-format or Base URL problem.
            return "服务商在同一次回复中重复使用了工具调用 ID，MiniCode 已拒绝这次回复以免执行错位的工具调用；请重试或更换模型。" + suffix
        return "\u6240\u9009 API \u683c\u5f0f\u65e0\u6cd5\u88ab\u5f53\u524d\u670d\u52a1\u5546\u6216\u7f51\u5173\u5904\u7406\uff0c\u8bf7\u68c0\u67e5 API \u683c\u5f0f\u4e0e Base URL\u3002MiniCode \u672a\u5207\u6362\u5230\u5176\u4ed6\u534f\u8bae\u3002" + suffix
    if kind == "prompt_too_long":
        return "\u8bf7\u6c42\u8d85\u51fa\u4e86\u6a21\u578b\u7684\u4e0a\u4e0b\u6587\u7a97\u53e3\u3002\u8bf7\u4f7f\u7528 /compact \u538b\u7f29\u5bf9\u8bdd\uff0c\u6216\u5728\u6a21\u578b\u8bbe\u7f6e\u4e2d\u628a\u4e0a\u4e0b\u6587\u7a97\u53e3\u8bbe\u4e3a\u8be5\u6a21\u578b\u7684\u771f\u5b9e\u5927\u5c0f\u3002" + suffix
    if kind == "media_size":
        return "\u56fe\u7247\u6216 PDF \u8d85\u51fa\u4e86\u6a21\u578b\u7684\u5927\u5c0f\u9650\u5236\uff0c\u8bf7\u7f29\u5c0f\u6216\u79fb\u9664\u9644\u4ef6\u540e\u91cd\u8bd5\u3002" + suffix
    if kind == "network":
        return "\u6a21\u578b\u670d\u52a1\u7f51\u7edc\u8bf7\u6c42\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\u3002" + suffix
    if kind == "application_network":
        return "应用网络策略拒绝或撤销了该操作。" + suffix
    return "\u6a21\u578b\u8c03\u7528\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\u6216\u5207\u6362\u6a21\u578b\u3002" + suffix


def _safe_provider_error_suffix(message: str | BaseException | None, provider_error_type: str) -> str:
    """Append safe provider diagnostics such as HTTP status/code.

    Keep provider response bodies out of user-facing text, but preserve compact
    metadata that explains what actually happened (for example HTTP 403).
    """
    text = _normalize_error_text(message)
    parts: list[str] = []
    if provider_error_type and provider_error_type != "unknown":
        parts.append(f"provider={provider_error_type}")

    status_codes = sorted(_extract_status_codes(message))
    for match in re.finditer(r"\bstatus=(\d{3})\b|\bhttp\s*(\d{3})\b", text, re.IGNORECASE):
        raw = match.group(1) or match.group(2)
        try:
            status_codes.append(int(raw))
        except (TypeError, ValueError):
            continue
    for status in sorted(set(status_codes)):
        parts.append(f"HTTP {status}")

    code_match = re.search(r"\bprovider_error_code=([A-Za-z0-9._:-]{1,80})", text)
    if code_match:
        parts.append(f"code={code_match.group(1)}")
    schema_match = re.search(r"\bprovider_error_schema_type=([A-Za-z0-9._:-]{1,80})", text)
    if schema_match:
        parts.append(f"type={schema_match.group(1)}")

    return f"\uff08{', '.join(parts)}\uff09" if parts else ""
