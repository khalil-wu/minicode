"""Read-only account quota/rate-limit collectors and sanitizers for official agents."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
from typing import Any

from backend.secret_redaction import redact_secrets
from backend.subprocesses import (
    SubprocessOutputLimitError,
    SubprocessTimeoutError,
    communicate_bounded,
    spawn_exec,
)

QUOTA_CACHE_TTL_SECONDS = 15.0
_MAX_QUOTA_STDOUT_BYTES = 1024 * 1024  # 1 MiB ceiling for quota probe output
_MAX_WINDOW_ID_LENGTH = 100
_VALID_PERIODS = {"five_hour", "seven_day", "weekly", "monthly", "unknown"}

_CODEX_PLAN_LABELS: dict[str, str] = {
    "plus": "Plus",
    "pro": "Pro 20x",
    "prolite": "Pro 5x",
    "team": "Team",
    "enterprise": "Enterprise",
    "edu": "Edu",
}

_CLAUDE_PLAN_LABELS: dict[str, str] = {
    "max": "Max",
    "pro": "Pro",
    "team": "Team",
    "enterprise": "Enterprise",
}


def _utc_iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _iso_from_unix(value: Any) -> str | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value <= 0 or value > 32503680000:
        return None
    try:
        return datetime.fromtimestamp(float(value), tz=timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    except (OverflowError, OSError, ValueError):
        return None


def _iso_from_ms(value: Any) -> str | None:
    if isinstance(value, str):
        stripped = value.strip()
        if not stripped:
            return None
        if stripped.isdigit():
            value = int(stripped)
        else:
            return _normalize_iso_string(stripped)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value <= 0:
        return None
    seconds = float(value) / 1000.0 if value > 10_000_000_000 else float(value)
    return _iso_from_unix(seconds)


def _normalize_iso_string(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or len(text) > 64:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _clamp_percent(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not math.isfinite(number) or number < 0.0:
        return None
    rounded = round(min(100.0, number), 1)
    return int(rounded) if rounded.is_integer() else rounded


def _used_percent_from_remaining_fraction(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not math.isfinite(number):
        return None
    clamped = min(1.0, max(0.0, number))
    if clamped <= 0.0:
        return 100
    if clamped >= 1.0:
        return 0
    return min(99, round((1.0 - clamped) * 100.0))


def _format_plan(raw: Any, mapping: dict[str, str] | None = None) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = redact_secrets(raw.strip())[:64]
    if not cleaned or cleaned.lower() == "unknown":
        return None
    if mapping and cleaned.lower() in mapping:
        return mapping[cleaned.lower()]
    return cleaned


def _valid_window_duration_minutes(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value) and value > 0
    except OverflowError:
        return False


def _make_window(
    window_id: str,
    label: str,
    period: str,
    used_percent: Any,
    *,
    resets_at: str | None = None,
    scope: str | None = None,
    window_duration_mins: Any = None,
) -> dict[str, Any] | None:
    pct = _clamp_percent(used_percent)
    if pct is None:
        return None
    safe_id = redact_secrets(str(window_id).strip())[:_MAX_WINDOW_ID_LENGTH]
    safe_label = redact_secrets(str(label).strip())[:160]
    if not safe_id or not safe_label:
        return None
    safe_period = period if period in _VALID_PERIODS else "unknown"
    entry: dict[str, Any] = {
        "id": safe_id,
        "label": safe_label,
        "period": safe_period,
        "used_percent": pct,
    }
    if scope:
        safe_scope = redact_secrets(str(scope).strip())[:100]
        if safe_scope:
            entry["scope"] = safe_scope
    if resets_at:
        entry["resets_at"] = resets_at
    if _valid_window_duration_minutes(window_duration_mins):
        entry["window_duration_mins"] = window_duration_mins
    return entry


def sanitize_quota(raw: Any) -> dict[str, Any] | None:
    """Validate and whitelist a parsed quota snapshot for public API serialization."""
    if not isinstance(raw, dict):
        return None
    windows: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for item in raw.get("windows") or []:
        if not isinstance(item, dict):
            continue
        window = _make_window(
            str(item.get("id") or ""),
            str(item.get("label") or ""),
            str(item.get("period") or "unknown"),
            item.get("used_percent"),
            resets_at=_normalize_iso_string(item.get("resets_at")),
            scope=item.get("scope") if isinstance(item.get("scope"), str) else None,
            window_duration_mins=item.get("window_duration_mins"),
        )
        if window and window["id"] not in seen_ids:
            seen_ids.add(window["id"])
            windows.append(window)
    reset_credits = raw.get("reset_credits")
    clean_credits: dict[str, Any] | None = None
    if isinstance(reset_credits, dict):
        count = reset_credits.get("available_count")
        if isinstance(count, int) and not isinstance(count, bool) and count > 0:
            expires_list = [
                ts for ts in (_normalize_iso_string(v) for v in (reset_credits.get("expires_at") or [])[:32])
                if ts
            ]
            expires_list.sort()
            next_exp = _normalize_iso_string(reset_credits.get("next_expires_at")) or (expires_list[0] if expires_list else None)
            clean_credits = {"available_count": count}
            if next_exp:
                clean_credits["next_expires_at"] = next_exp
            if expires_list:
                clean_credits["expires_at"] = expires_list
    if not windows and clean_credits is None:
        return None
    payload: dict[str, Any] = {
        "fetched_at": _normalize_iso_string(raw.get("fetched_at")) or _utc_iso_now(),
        "windows": windows[:16],
    }
    plan = raw.get("plan")
    if isinstance(plan, str) and plan.strip():
        payload["plan"] = redact_secrets(plan.strip())[:64]
    if clean_credits is not None:
        payload["reset_credits"] = clean_credits
    return payload


def _parse_codex_bucket(bucket: Any) -> dict[str, Any] | None:
    if not isinstance(bucket, dict):
        return None
    if bucket.get("limitId") not in (None, "codex"):
        return None
    windows: list[dict[str, Any]] = []
    for role in ("primary", "secondary"):
        raw_win = bucket.get(role)
        if not isinstance(raw_win, dict):
            continue
        mins = raw_win.get("windowDurationMins")
        if mins == 300:
            wid, label, period = "five_hour", "5 小时限额", "five_hour"
        elif mins == 10080:
            wid, label, period = "seven_day", "7 天限额", "seven_day"
        elif _valid_window_duration_minutes(mins):
            wid, label, period = f"window_{mins}m", f"{mins}m 限额", "unknown"
        else:
            continue
        item = _make_window(
            wid,
            label,
            period,
            raw_win.get("usedPercent"),
            resets_at=_iso_from_unix(raw_win.get("resetsAt")),
            window_duration_mins=mins,
        )
        if item:
            # Desktop RZ9n preserves each role when the display keys collide.
            if windows and windows[0]["id"] == item["id"]:
                suffix = f"_{role}"
                base_id = item["id"][:_MAX_WINDOW_ID_LENGTH - len(suffix)]
                item["id"] = f"{base_id}{suffix}"
            windows.append(item)
    return {"windows": windows, "plan": bucket.get("planType")} if windows else None


def parse_codex_quota(rate_limits_response: Any, account_payload: Any = None) -> dict[str, Any] | None:
    """Parse Codex `account/rateLimits/read` and optional `account/read` into a quota snapshot."""
    if not isinstance(rate_limits_response, dict):
        return None
    body = rate_limits_response.get("result") if isinstance(rate_limits_response.get("result"), dict) else rate_limits_response
    candidates: list[dict[str, Any]] = []
    base = _parse_codex_bucket(body.get("rateLimits"))
    if base:
        candidates.append(base)
    by_id = body.get("rateLimitsByLimitId")
    if isinstance(by_id, dict) and isinstance(by_id.get("codex"), dict):
        codex_bucket = _parse_codex_bucket(by_id["codex"])
        if codex_bucket:
            candidates.append(codex_bucket)
    if not candidates:
        return None
    best = max(
        candidates,
        key=lambda c: sum(1 for w in c["windows"] if w["period"] in {"five_hour", "seven_day"}),
    )
    account = account_payload.get("account") if isinstance(account_payload, dict) and isinstance(account_payload.get("account"), dict) else account_payload
    plan_raw = (account or {}).get("planType") if isinstance(account, dict) else None
    if not plan_raw:
        plan_raw = best.get("plan")
    credits_raw = body.get("rateLimitResetCredits")
    reset_credits: dict[str, Any] | None = None
    if isinstance(credits_raw, dict):
        count = credits_raw.get("availableCount")
        if isinstance(count, int) and not isinstance(count, bool) and count > 0:
            exp_list = []
            for entry in credits_raw.get("credits") or []:
                if not isinstance(entry, dict):
                    continue
                if entry.get("status") not in (None, "available"):
                    continue
                iso = _iso_from_unix(entry.get("expiresAt"))
                if iso:
                    exp_list.append(iso)
            exp_list.sort()
            reset_credits = {
                "available_count": count,
                **({"next_expires_at": exp_list[0], "expires_at": exp_list} if exp_list else {}),
            }
    return sanitize_quota({
        "plan": _format_plan(plan_raw, _CODEX_PLAN_LABELS),
        "fetched_at": _utc_iso_now(),
        "windows": best["windows"],
        **({"reset_credits": reset_credits} if reset_credits else {}),
    })


def parse_claude_quota(usage_payload: Any, account_payload: Any = None) -> dict[str, Any] | None:
    """Parse Claude Agent SDK `SDKControlGetUsageResponse` into a quota snapshot."""
    if not isinstance(usage_payload, dict):
        return None
    if not usage_payload.get("rate_limits_available") or not isinstance(usage_payload.get("rate_limits"), dict):
        return None
    limits = usage_payload["rate_limits"]
    windows: list[dict[str, Any]] = []

    def add_window(wid: str, label: str, period: str, raw_val: Any, scope: str | None = None) -> None:
        if not isinstance(raw_val, dict):
            return
        item = _make_window(
            wid,
            label,
            period,
            raw_val.get("utilization"),
            resets_at=_normalize_iso_string(raw_val.get("resets_at")),
            scope=scope,
        )
        if item:
            windows.append(item)

    add_window("five_hour", "5 小时限额", "five_hour", limits.get("five_hour"))
    add_window("seven_day", "7 天限额", "seven_day", limits.get("seven_day"))
    add_window("seven_day_opus", "Opus · 7 天", "seven_day", limits.get("seven_day_opus"), scope="Opus")
    add_window("seven_day_sonnet", "Sonnet · 7 天", "seven_day", limits.get("seven_day_sonnet"), scope="Sonnet")
    add_window("seven_day_oauth_apps", "OAuth Apps · 7 天", "seven_day", limits.get("seven_day_oauth_apps"), scope="OAuth apps")
    for idx, entry in enumerate(limits.get("model_scoped") or []):
        if not isinstance(entry, dict):
            continue
        display_name = str(entry.get("display_name") or entry.get("model") or f"Model {idx + 1}").strip()
        if not display_name:
            continue
        add_window(f"model_{idx}_{display_name[:32]}", f"{display_name} · 7 天", "seven_day", entry, scope=display_name)

    if not windows:
        return None
    plan_raw = usage_payload.get("subscription_type") or (account_payload or {}).get("subscriptionType") if isinstance(account_payload, dict) else usage_payload.get("subscription_type")
    return sanitize_quota({
        "plan": _format_plan(plan_raw, _CLAUDE_PLAN_LABELS),
        "fetched_at": _utc_iso_now(),
        "windows": windows,
    })


def parse_antigravity_usage_payload(payload: Any) -> dict[str, Any] | None:
    """Parse Antigravity `--print=/usage --output-format stream-json` NDJSON event lines."""
    lines = payload.splitlines() if isinstance(payload, str) else list(payload or [])
    usage_data: dict[str, Any] | None = None
    for raw_line in lines:
        if isinstance(raw_line, str):
            stripped = raw_line.strip()
            if not stripped:
                continue
            try:
                obj = json.loads(stripped)
            except json.JSONDecodeError:
                continue
        else:
            obj = raw_line if isinstance(raw_line, dict) else None
        if not isinstance(obj, dict):
            continue
        if isinstance(obj.get("groups"), list):
            usage_data = obj
            continue
        if obj.get("type") == "command_result" or obj.get("name") == "usage":
            if obj.get("name") == "usage" and isinstance(obj.get("data"), dict):
                usage_data = obj["data"]
                continue
            inner = obj.get("command_result")
            if isinstance(inner, dict) and inner.get("name") == "usage" and isinstance(inner.get("data"), dict):
                usage_data = inner["data"]
    if not isinstance(usage_data, dict) or not isinstance(usage_data.get("groups"), list):
        return None

    windows: list[dict[str, Any]] = []
    for g_idx, group in enumerate(usage_data["groups"]):
        if not isinstance(group, dict) or not isinstance(group.get("buckets"), list):
            continue
        group_name = str(group.get("name") or "").strip()
        for b_idx, bucket in enumerate(group["buckets"]):
            if not isinstance(bucket, dict):
                continue
            used = _used_percent_from_remaining_fraction(bucket.get("remaining_fraction"))
            if used is None:
                continue
            raw_window = str(bucket.get("window") or "").strip().lower()
            if raw_window == "5h":
                period, w_text = "five_hour", "5 小时"
            elif raw_window == "weekly":
                period, w_text = "weekly", "周"
            elif raw_window:
                period, w_text = "unknown", raw_window
            else:
                bucket_id = str(bucket.get("id") or f"bucket_{g_idx}_{b_idx}").strip()
                period, w_text = "unknown", bucket_id
            label = f"{group_name} · {w_text}" if group_name else w_text
            wid = f"{group_name.lower().replace(' ', '_')}_{raw_window or b_idx}_{b_idx}"
            item = _make_window(
                wid,
                label,
                period,
                used,
                resets_at=_normalize_iso_string(bucket.get("reset_time")),
                scope=group_name or None,
            )
            if item:
                windows.append(item)

    if not windows:
        return None
    windows.sort(key=lambda w: (0 if w["period"] == "five_hour" else 1 if w["period"] == "weekly" else 2))
    return sanitize_quota({
        "fetched_at": _utc_iso_now(),
        "windows": windows,
    })


def _strip_antigravity_acp_args(raw_args: Any) -> list[str]:
    """Drop `acp` subcommand and ACP-only flags before calling top-level `--print=/usage`."""
    cleaned: list[str] = []
    skip_next = False
    for index, token in enumerate(list(raw_args or [])):
        text = str(token)
        if skip_next:
            skip_next = False
            continue
        if index == 0 and text == "acp":
            continue
        if text in {"--gemini-dir", "--app-data-dir"}:
            skip_next = True
            continue
        if text.startswith(("--gemini-dir=", "--app-data-dir=")):
            continue
        cleaned.append(text)
    return cleaned


async def fetch_antigravity_quota(spec: dict[str, Any], *, timeout: float = 10.0) -> dict[str, Any] | None:
    """Invoke `agy --print=/usage --output-format stream-json` without running a model turn."""
    command = spec.get("command")
    if not command or not Path(str(command)).is_file():
        return None
    raw_env = spec.get("env")
    source_env = dict(raw_env) if raw_env is not None else dict(os.environ)
    env = {
        key: value
        for key, value in source_env.items()
        if key not in {"DISPLAY", "WAYLAND_DISPLAY"}
    }
    try:
        child = await spawn_exec(
            str(command),
            *_strip_antigravity_acp_args(spec.get("args")),
            "--print=/usage",
            "--output-format",
            "stream-json",
            cwd=spec.get("cwd") or None,
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
    except OSError:
        return None
    try:
        stdout, _ = await communicate_bounded(
            child,
            timeout=timeout,
            stdout_limit_bytes=_MAX_QUOTA_STDOUT_BYTES,
            stderr_limit_bytes=0,
        )
    except (SubprocessTimeoutError, SubprocessOutputLimitError, OSError):
        return None
    if child.returncode != 0:
        return None
    parsed_lines: list[dict[str, Any]] = []
    for line in stdout.decode("utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            parsed_lines.append(obj)
    return parse_antigravity_usage_payload(parsed_lines)


def parse_cursor_quota(usage_payload: Any, plan_payload: Any = None) -> dict[str, Any] | None:
    """Parse Cursor DashboardService period usage and plan info into a quota snapshot."""
    if not isinstance(usage_payload, dict):
        return None
    buckets = usage_payload.get("planUsage")
    if not isinstance(buckets, dict):
        return None
    resets_at = _iso_from_ms(usage_payload.get("billingCycleEnd"))
    windows: list[dict[str, Any]] = []
    auto_win = _make_window(
        "auto_monthly",
        "Auto · 月度",
        "monthly",
        buckets.get("autoPercentUsed"),
        resets_at=resets_at,
        scope="Auto",
    )
    if auto_win:
        windows.append(auto_win)
    api_win = _make_window(
        "api_monthly",
        "API · 月度",
        "monthly",
        buckets.get("apiPercentUsed"),
        resets_at=resets_at,
        scope="API",
    )
    if api_win:
        windows.append(api_win)
    if not windows:
        return None
    plan_info = plan_payload.get("planInfo") if isinstance(plan_payload, dict) else None
    plan_raw = plan_info.get("planName") if isinstance(plan_info, dict) else None
    return sanitize_quota({
        "plan": _format_plan(plan_raw),
        "fetched_at": _utc_iso_now(),
        "windows": windows,
    })
