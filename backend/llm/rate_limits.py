"""Codex rate_limits.rs wire parsing and state/session.rs sparse updates."""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping
from copy import deepcopy
from typing import Any


_INTEGER = re.compile(r"[+-]?[0-9]+")
_FLOAT = re.compile(r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")
_PLAN_TYPES = frozenset({
    "free", "go", "plus", "pro", "prolite", "promax", "team", "business", "ent26",
    "self_serve_business_prolite", "self_serve_business_usage_based",
    "enterprise_cbp_automation", "enterprise_cbp_usage_based", "enterprise", "edu",
    "edu_plus", "edu_pro", "sci", "sci_plus", "unknown",
})
_ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


def _ascii_lower(value: str) -> str:
    return value.translate(_ASCII_LOWER)


def _snapshot(**fields: Any) -> dict[str, Any]:
    return {"limit_id": None, "limit_name": None, "normal_model_slug": None,
        "primary": None, "secondary": None, "credits": None, "individual_limit": None,
        "spend_control_reached": None, "plan_type": None, "rate_limit_reached_type": None, **fields}


def normalize_limit_id(name: str) -> str:
    return _ascii_lower(name.strip()).replace("-", "_")


def _header(headers: Mapping[str, str], name: str) -> str | None:
    # HeaderMap::get reads the first value, not a comma-joined duplicate.
    get_list = getattr(headers, "get_list", None)
    if callable(get_list):
        values = get_list(name)
        value = values[0] if values else None
    else:
        value = next((value for key, value in headers.items() if _ascii_lower(key) == name), None)
    # HeaderValue::to_str rejects bytes outside visible ASCII (and HTAB).
    return value if isinstance(value, str) and all(char == "\t" or " " <= char <= "~" for char in value) else None


def _header_number(headers: Mapping[str, str], name: str, *, integer: bool = False):
    raw = _header(headers, name)
    if not isinstance(raw, str) or not (_INTEGER if integer else _FLOAT).fullmatch(raw):
        return None
    try:
        value = int(raw) if integer else float(raw)
    except (ValueError, OverflowError):
        return None
    if integer:
        return value if -(2 ** 63) <= value < 2 ** 63 else None
    return value if math.isfinite(value) else None


def _header_bool(headers: Mapping[str, str], name: str) -> bool | None:
    raw = _header(headers, name)
    if isinstance(raw, str):
        if _ascii_lower(raw) == "true" or raw == "1":
            return True
        if _ascii_lower(raw) == "false" or raw == "0":
            return False
    return None


def _header_window(headers: Mapping[str, str], prefix: str) -> dict[str, Any] | None:
    used = _header_number(headers, prefix + "-used-percent")
    if used is None:
        return None
    minutes = _header_number(headers, prefix + "-window-minutes", integer=True)
    resets = _header_number(headers, prefix + "-reset-at", integer=True)
    if used == 0.0 and (minutes is None or minutes == 0) and resets is None:
        return None
    return {"used_percent": used, "window_minutes": minutes, "resets_at": resets}


def parse_rate_limit_for_limit(headers: Mapping[str, str], limit_id: str | None = None) -> dict[str, Any]:
    normalized = (limit_id.strip() if limit_id else "") or "codex"
    normalized = _ascii_lower(normalized).replace("_", "-")
    prefix = "x-" + normalized
    credits = None
    has_credits = _header_bool(headers, "x-codex-credits-has-credits")
    unlimited = _header_bool(headers, "x-codex-credits-unlimited")
    if has_credits is not None and unlimited is not None:
        balance = _header(headers, "x-codex-credits-balance")
        credits = {"has_credits": has_credits, "unlimited": unlimited,
            "balance": balance.strip() or None if isinstance(balance, str) else None}
    name = _header(headers, prefix + "-limit-name")
    return _snapshot(limit_id=normalize_limit_id(normalized),
        limit_name=name.strip() or None if isinstance(name, str) else None,
        primary=_header_window(headers, prefix + "-primary"),
        secondary=_header_window(headers, prefix + "-secondary"), credits=credits)


def parse_all_rate_limits(headers: Mapping[str, str]) -> list[dict[str, Any]]:
    snapshots = [parse_rate_limit_for_limit(headers)]
    suffix = "-primary-used-percent"
    ids = {normalize_limit_id(_ascii_lower(name)[2:-len(suffix)]) for name in headers
        if _ascii_lower(name).startswith("x-") and _ascii_lower(name).endswith(suffix)} - {"codex"}
    for limit_id in sorted(ids):
        snapshot = parse_rate_limit_for_limit(headers, limit_id)
        if any(snapshot[key] is not None for key in ("primary", "secondary", "credits")):
            snapshots.append(snapshot)
    return snapshots


def _optional_string(value: Any) -> str | None:
    if value is not None and not isinstance(value, str):
        raise ValueError("Invalid optional string")
    return value


def _optional_i64(value: Any) -> int | None:
    if value is not None and (type(value) is not int or not -(2 ** 63) <= value < 2 ** 63):
        raise ValueError("Invalid optional i64")
    return value


def _event_window(value: Any) -> dict[str, Any] | None:
    if value is None:
        return None
    if not isinstance(value, Mapping):
        raise ValueError("Invalid rate-limit window")
    used = value.get("used_percent")
    if type(used) not in {int, float} or not math.isfinite(used):
        raise ValueError("Invalid rate-limit percentage")
    return {"used_percent": float(used), "window_minutes": _optional_i64(value.get("window_minutes")),
        "resets_at": _optional_i64(value.get("reset_at"))}


def parse_rate_limit_event(payload: str | Mapping[str, Any]) -> dict[str, Any] | None:
    try:
        event = json.loads(payload) if isinstance(payload, str) else payload
        if not isinstance(event, Mapping) or event.get("type") != "codex.rate_limits":
            return None
        details = event.get("rate_limits")
        if details is not None and not isinstance(details, Mapping):
            return None
        credits = event.get("credits")
        if credits is not None:
            if not isinstance(credits, Mapping) or type(credits.get("has_credits")) is not bool or type(credits.get("unlimited")) is not bool:
                return None
            credits = {"has_credits": credits["has_credits"], "unlimited": credits["unlimited"],
                "balance": _optional_string(credits.get("balance"))}
        plan = _optional_string(event.get("plan_type"))
        if plan is not None and plan not in _PLAN_TYPES:
            plan = "unknown"
        metered = _optional_string(event.get("metered_limit_name"))
        limit = _optional_string(event.get("limit_name"))
        name = metered if metered is not None else limit
        return _snapshot(limit_id=normalize_limit_id(name) if name is not None else "codex",
            primary=_event_window(details.get("primary")) if details is not None else None,
            secondary=_event_window(details.get("secondary")) if details is not None else None,
            credits=credits, plan_type=plan)
    except (TypeError, ValueError, OverflowError, RecursionError):
        return None


def merge_rate_limit_fields(previous: dict[str, Any] | None, snapshot: dict[str, Any]) -> dict[str, Any]:
    merged = deepcopy(snapshot)
    if merged.get("limit_id") is None:
        merged["limit_id"] = "codex"
    for field in ("credits", "individual_limit", "spend_control_reached", "plan_type"):
        if merged.get(field) is None:
            merged[field] = deepcopy(previous.get(field)) if previous is not None else None
    return merged


def accumulate_token_usage_info(previous: dict[str, Any] | None, usage: Mapping[str, Any], context_window: int | None,
    *, includes_reasoning: bool = False, append_usage: bool = True, spending_only: bool = False) -> dict[str, Any]:
    """Core TokenUsageInfo keeps the last sample and cumulative request usage."""
    fields = ("input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens")
    last = {key: int(usage.get(key) or 0) for key in fields}
    last["cache_write_input_tokens"] = int(usage.get("cache_write_input_tokens") or usage.get("cache_creation_input_tokens") or 0)
    prior = previous.get("total_token_usage", {}) if previous is not None else {}
    info = deepcopy(previous) if previous is not None else {
        "last_token_usage": {key: 0 for key in fields}, "model_context_window": context_window}
    info["total_token_usage"] = {key: int(prior.get(key) or 0) + (last[key] if append_usage else 0) for key in fields}
    if not spending_only:
        info["last_token_usage"] = last
        info["last_usage_includes_reasoning"] = includes_reasoning
        if context_window is not None:
            info["model_context_window"] = context_window
    return info


def add_spending_token_usage_info(previous: dict[str, Any] | None, usage: Mapping[str, Any],
    context_window: int | None) -> dict[str, Any]:
    """Session SpendingOnly adds total while retaining the stored sampling baseline."""
    return accumulate_token_usage_info(previous, usage, context_window, spending_only=True)


def token_usage_info_for_api(info: Mapping[str, Any]) -> dict[str, Any]:
    fields = {"inputTokens": "input_tokens", "cachedInputTokens": "cached_input_tokens", "cacheWriteInputTokens": "cache_write_input_tokens",
        "outputTokens": "output_tokens", "reasoningOutputTokens": "reasoning_output_tokens", "totalTokens": "total_tokens"}
    def usage(value):
        return {key: int(value.get(native) or 0) for key, native in fields.items()}
    return {"total": usage(info["total_token_usage"]), "last": usage(info["last_token_usage"]),
        "modelContextWindow": info.get("model_context_window")}


def rate_limit_snapshot_for_api(snapshot: dict[str, Any]) -> dict[str, Any]:
    # account.rs::From<CoreRateLimitWindow> rounds away from zero and saturates i32.
    def window(value):
        if value is None:
            return None
        used = value["used_percent"]
        rounded = math.floor(used + 0.5) if used >= 0 else math.ceil(used - 0.5)
        return {"usedPercent": min(2 ** 31 - 1, max(-(2 ** 31), rounded)),
            "windowDurationMins": value.get("window_minutes"), "resetsAt": value.get("resets_at")}
    return {"limitId": snapshot.get("limit_id"), "limitName": snapshot.get("limit_name"),
        "normalModelSlug": snapshot.get("normal_model_slug"),
        "primary": window(snapshot.get("primary")), "secondary": window(snapshot.get("secondary")),
        "credits": ({"hasCredits": snapshot["credits"]["has_credits"], "unlimited": snapshot["credits"]["unlimited"],
            "balance": snapshot["credits"].get("balance")} if snapshot.get("credits") is not None else None),
        "individualLimit": ({"limit": snapshot["individual_limit"]["limit"],
            "used": snapshot["individual_limit"]["used"],
            "remainingPercent": snapshot["individual_limit"]["remaining_percent"],
            "resetsAt": snapshot["individual_limit"]["resets_at"]}
            if snapshot.get("individual_limit") is not None else None),
        "spendControlReached": snapshot.get("spend_control_reached"), "planType": snapshot.get("plan_type"),
        "rateLimitReachedType": snapshot.get("rate_limit_reached_type")}
