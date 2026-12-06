"""Native verification wire contracts for builds without a local key provider."""
from __future__ import annotations

import base64
import binascii
from dataclasses import dataclass
import re
from typing import Any, Callable

from .protocol import INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, JsonRpcError


UNAVAILABLE_MESSAGE = "User verification is not available in this build or account."


@dataclass(frozen=True)
class GuardedResponse:
    """Provider result revalidated synchronously after outgoing capacity is reserved."""

    payload: Any
    check: Callable[[], None]


def cancelled_error() -> JsonRpcError:
    return JsonRpcError(INTERNAL_ERROR, "User verification was cancelled.", {"type": "cancelled", "reason": "interrupted"})


def unavailable_error() -> JsonRpcError:
    return JsonRpcError(
        INTERNAL_ERROR,
        UNAVAILABLE_MESSAGE,
        {"type": "unavailable", "reason": "providerUnavailable"},
    )


def validate_params(method: str, params: dict[str, Any]) -> None:
    """Match serde's closed parameter objects before native/content validation."""
    fields = {"challenge", "title", "description"} if method == "userVerification/verify" else set()
    if set(params) != fields or any(not isinstance(params[field], str) for field in fields):
        raise JsonRpcError(INVALID_REQUEST, f"Invalid request: {method} params do not match the protocol")


def validate_cancel_params(params: dict[str, Any]) -> str | int:
    if set(params) != {"requestId"} or type(params["requestId"]) not in {str, int}:
        raise JsonRpcError(INVALID_REQUEST, "Invalid request: userVerification/cancel requires only a string or integer requestId")
    request_id = params["requestId"]
    # RequestId::Integer uses i64 rather than Python's arbitrary-precision integer.
    if isinstance(request_id, int) and not -(1 << 63) <= request_id < (1 << 63):
        raise JsonRpcError(INVALID_REQUEST, "Invalid request: userVerification/cancel requestId is outside i64")
    return request_id


def validate_challenge(params: dict[str, Any]) -> None:
    def invalid() -> JsonRpcError:
        return JsonRpcError(
            INVALID_PARAMS,
            "Invalid verification challenge or display text.",
            {"type": "invalidRequest", "reason": "invalidParams"},
        )

    challenge, title, description = (params[field] for field in ("challenge", "title", "description"))
    try:
        if len(challenge) > 5462 or not 1 <= len(title.encode("utf-8")) <= 256 or len(description.encode("utf-8")) > 4096:
            raise invalid()
        if not re.fullmatch(r"[A-Za-z0-9_-]*", challenge):
            raise invalid()
        decoded = base64.b64decode(challenge + "=" * (-len(challenge) % 4), altchars=b"-_", validate=True)
        if not 1 <= len(decoded) <= 4096 or base64.urlsafe_b64encode(decoded).rstrip(b"=").decode("ascii") != challenge:
            raise invalid()
    except (binascii.Error, ValueError, UnicodeError):
        raise invalid() from None


def unavailable_response(method: str, params: dict[str, Any], origin: str) -> dict[str, Any] | GuardedResponse:
    validate_params(method, params)
    if method == "userVerification/status":
        return GuardedResponse({"credentialId": None, "unavailableReason": "providerUnavailable", "unavailableMessage": UNAVAILABLE_MESSAGE}, lambda: None)
    # A network peer must sign with its own device; reject before challenge validation.
    if origin in {"websocket", "remoteControl"}:
        raise unavailable_error()
    if method == "userVerification/verify":
        validate_challenge(params)
    raise unavailable_error()
