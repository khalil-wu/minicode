"""Codex v2 turn input decoding. See NOTICE.source-additional-context."""
from __future__ import annotations

from collections.abc import Mapping
import re
from typing import Any

from .protocol import INVALID_REQUEST, JsonRpcError
from .thread_items import invalid_type, required_string


def _kind(value: Any) -> str:
    # Serde accepts a unit enum as a string or a one-entry map with a null payload.
    payload = None
    if isinstance(value, Mapping):
        if len(value) != 1:
            raise JsonRpcError(INVALID_REQUEST, "Invalid request: invalid value: map, expected map with a single key")
        (value, payload), = value.items()
    if not isinstance(value, str):
        raise invalid_type(value, "string or map")
    if value not in ("untrusted", "application"):
        raise JsonRpcError(INVALID_REQUEST,
            f"Invalid request: unknown variant `{value}`, expected `untrusted` or `application`")
    if payload is not None:
        raise invalid_type(payload, "unit")
    return value


def decode_additional_context(raw: Any) -> dict[str, dict[str, str]] | None:
    """Decode Option<BTreeMap<String, AdditionalContextEntry>> before capability checks."""
    if raw is None:
        return None
    if not isinstance(raw, Mapping):
        raise invalid_type(raw, "a map")
    entries: dict[str, dict[str, str]] = {}
    for key, entry in raw.items():
        if not isinstance(key, str):
            raise invalid_type(key, "a string")
        if isinstance(entry, list):
            if len(entry) < 3:
                raise JsonRpcError(INVALID_REQUEST,
                    f"Invalid request: invalid length {len(entry)}, expected struct AdditionalContextEntry with 3 elements")
            if len(entry) > 3:
                raise JsonRpcError(INVALID_REQUEST,
                    f"Invalid request: invalid length {len(entry)}, expected 3 elements in sequence")
            entry = dict(zip(("value", "kind", "name"), entry, strict=True))
        if not isinstance(entry, Mapping):
            raise invalid_type(entry, "struct AdditionalContextEntry")
        value = required_string(entry, "value")
        if "kind" not in entry:
            raise JsonRpcError(INVALID_REQUEST, "Invalid request: missing field `kind`")
        kind = _kind(entry["kind"])
        name = entry.get("name")
        if name is not None and not isinstance(name, str):
            raise invalid_type(name, "a string")
        try:
            key.encode("utf-8")
            value.encode("utf-8")
        except UnicodeEncodeError as exc:
            raise JsonRpcError(INVALID_REQUEST, "Invalid request: additional context requires valid UTF-8") from exc
        entries[key] = {"kind": kind, "value": value, **({"name": name} if name is not None else {})}
    return dict(sorted(entries.items()))


def validate_additional_context_names(entries: dict[str, dict[str, str]] | None) -> None:
    """Validate in key order after the capability and thread checks."""
    for entry in (entries or {}).values():
        if "name" not in entry:
            continue
        if entry["kind"] == "application":
            raise JsonRpcError(INVALID_REQUEST, "additional context name is only supported for untrusted context")
        if not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", entry["name"]):
            raise JsonRpcError(INVALID_REQUEST, "additional context name must match [a-z][a-z0-9_]{0,63}")
