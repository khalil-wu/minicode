"""HTTP response debug-header extraction and redacted telemetry error summaries.

1:1 port of Codex `codex-rs/response-debug-context/src/lib.rs`.
"""

from __future__ import annotations

import base64
from collections.abc import Mapping
from dataclasses import dataclass
import json
from typing import Any

REQUEST_ID_HEADER: str = "x-request-id"
OAI_REQUEST_ID_HEADER: str = "x-oai-request-id"
CF_RAY_HEADER: str = "cf-ray"
AUTH_ERROR_HEADER: str = "x-openai-authorization-error"
X_ERROR_JSON_HEADER: str = "x-error-json"


@dataclass(frozen=True, slots=True)
class ResponseDebugContext:
    """Upstream diagnostic identifiers extracted from HTTP response headers."""

    request_id: str | None = None
    cf_ray: str | None = None
    auth_error: str | None = None
    auth_error_code: str | None = None

    def is_empty(self) -> bool:
        return not (self.request_id or self.cf_ray or self.auth_error or self.auth_error_code)

    def to_dict(self) -> dict[str, str]:
        result: dict[str, str] = {}
        if self.request_id:
            result["request_id"] = self.request_id
        if self.cf_ray:
            result["cf_ray"] = self.cf_ray
        if self.auth_error:
            result["auth_error"] = self.auth_error
        if self.auth_error_code:
            result["auth_error_code"] = self.auth_error_code
        return result


def _lookup_header(headers: Mapping[str, Any] | Any, name: str) -> str | None:
    if headers is None:
        return None
    target = name.lower()
    # httpx.Headers supports case-insensitive .get(); plain dicts may not.
    getter = getattr(headers, "get", None)
    if callable(getter):
        direct = getter(name)
        if direct is None:
            direct = getter(target)
        if isinstance(direct, str) and direct.strip():
            return direct.strip()
        if isinstance(direct, bytes):
            decoded = direct.decode("latin-1", errors="ignore").strip()
            if decoded:
                return decoded
    items = getattr(headers, "items", None)
    if callable(items):
        for raw_key, raw_val in items():
            key_str = raw_key.decode("latin-1", errors="ignore") if isinstance(raw_key, bytes) else str(raw_key)
            if key_str.lower() == target:
                val_str = raw_val.decode("latin-1", errors="ignore") if isinstance(raw_val, bytes) else str(raw_val)
                if val_str.strip():
                    return val_str.strip()
    return None


def _decode_x_error_json_code(encoded: str | None) -> str | None:
    if not encoded:
        return None
    raw = encoded.strip()
    if not raw:
        return None
    try:
        padded = raw + ("=" * (-len(raw) % 4))
        decoded = base64.b64decode(padded, validate=False)
        parsed = json.loads(decoded.decode("utf-8"))
    except Exception:
        return None
    if not isinstance(parsed, Mapping):
        return None
    err = parsed.get("error")
    if not isinstance(err, Mapping):
        return None
    code = err.get("code")
    if isinstance(code, str) and code.strip():
        return code.strip()
    return None


def extract_response_debug_context_from_headers(headers: Any) -> ResponseDebugContext:
    """Extract `request_id`, `cf_ray`, `auth_error`, and base64 `x-error-json` `error.code`."""
    if headers is None:
        return ResponseDebugContext()
    request_id = _lookup_header(headers, REQUEST_ID_HEADER) or _lookup_header(headers, OAI_REQUEST_ID_HEADER)
    cf_ray = _lookup_header(headers, CF_RAY_HEADER)
    auth_error = _lookup_header(headers, AUTH_ERROR_HEADER)
    auth_error_code = _decode_x_error_json_code(_lookup_header(headers, X_ERROR_JSON_HEADER))
    return ResponseDebugContext(
        request_id=request_id,
        cf_ray=cf_ray,
        auth_error=auth_error,
        auth_error_code=auth_error_code,
    )


def extract_response_debug_context_from_exception(exc: BaseException | None) -> ResponseDebugContext:
    """Walk an exception chain and return the first non-empty ResponseDebugContext."""
    if exc is None:
        return ResponseDebugContext()
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        attached = getattr(current, "response_debug_context", None)
        if isinstance(attached, ResponseDebugContext) and not attached.is_empty():
            return attached
        response = getattr(current, "response", None)
        if response is not None:
            ctx = extract_response_debug_context_from_headers(getattr(response, "headers", None))
            if not ctx.is_empty():
                return ctx
        headers = getattr(current, "headers", None)
        if headers is not None:
            ctx = extract_response_debug_context_from_headers(headers)
            if not ctx.is_empty():
                return ctx
        req_id = getattr(current, "request_id", None)
        if isinstance(req_id, str) and req_id.strip():
            return ResponseDebugContext(request_id=req_id.strip())
        current = current.__cause__ or current.__context__
    return ResponseDebugContext()


def telemetry_http_error_message(status_code: int) -> str:
    """Return a body-free telemetry summary for an HTTP error status."""
    return f"http {int(status_code)}"


def telemetry_error_summary(exc: BaseException) -> str:
    """Generate a redacted telemetry error summary omitting upstream HTTP error bodies."""
    import httpx

    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, httpx.HTTPStatusError) and current.response is not None:
            return telemetry_http_error_message(current.response.status_code)
        status_code = getattr(current, "status_code", None)
        if isinstance(status_code, int) and not isinstance(status_code, bool) and status_code >= 400:
            return telemetry_http_error_message(status_code)
        if isinstance(current, (TimeoutError, httpx.TimeoutException)):
            return "timeout"
        current = current.__cause__ or current.__context__
    return str(exc) or type(exc).__name__
