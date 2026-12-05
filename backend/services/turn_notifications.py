"""Codex desktop completion decisions (Pnn / Inn / dlc in installed Source)."""

from __future__ import annotations

import json
import re
from typing import Any

_FENCED_BLOCK_RE = re.compile(r"^(```|~~~)[^\n]*\n([\s\S]*?)\n?\1$")
_ESCAPE_TAG_RE = re.compile(r"^<escape>([\s\S]*?)</escape>$", flags=re.I)


def heartbeat_user_message(automation_id: str, current_time_iso: str, prompt: str) -> str:
    return (f"<heartbeat>\n  <automation_id>{automation_id}</automation_id>\n"
            f"  <current_time_iso>{current_time_iso}</current_time_iso>\n"
            f"  <instructions>\n{prompt}\n  </instructions>\n</heartbeat>\n")


def heartbeat_assistant_message(text: str, *, heartbeat: bool) -> dict[str, Any] | None:
    unwrapped = re.fullmatch(r"<!\[CDATA\[ ([\s\S]*) \]\]>", text)
    if heartbeat and (unwrapped[1] if unwrapped else text).strip() == "DONT_NOTIFY":
        return {"decision": "DONT_NOTIFY", "visible_text": "", "notification_message": None}
    visible = re.sub(r"```(?:xml)?\s*<heartbeat>[\s\S]*?</heartbeat>\s*```", "", text.strip(), flags=re.I)
    visible = re.sub(r"<heartbeat>[\s\S]*?</heartbeat>", "", visible, flags=re.I).strip()
    envelopes = list(re.finditer(r"<heartbeat>[\s\S]*?</heartbeat>", text.strip(), flags=re.I))
    if visible == text.strip() or not envelopes:
        return None
    envelope = envelopes[-1][0]
    decision = re.search(r"<decision>\s*(NOTIFY|DONT_NOTIFY)\s*</decision>", envelope, flags=re.I)
    if decision is None:
        return None
    message = re.search(r"<message>\s*([\s\S]*?)\s*</message>", envelope, flags=re.I)
    notification_message = message[1].strip() if message else ""
    message_cdata = re.fullmatch(r"<!\[CDATA\[([\s\S]*)\]\]>", notification_message)
    if message_cdata:
        notification_message = message_cdata[1].strip()
    return {"decision": decision[1].upper(), "visible_text": visible,
            "notification_message": notification_message or None}


def _match_skip_sentinel_literal(candidate: str) -> dict[str, Any] | None:
    trimmed = candidate.strip()
    if not trimmed:
        return None
    if re.fullmatch(r"::\s*SKIP_COMPLETION\s*::", trimmed):
        return {"type": "skip_completion"}
    if trimmed == "skip_notification":
        return {"type": "skip_notification"}
    if trimmed.startswith("{") and trimmed.endswith("}"):
        try:
            parsed = json.loads(trimmed)
        except ValueError:
            return None
        if not isinstance(parsed, dict) or parsed.get("type") != "skip_notification":
            return None
        if not set(parsed.keys()) <= {"type", "reason"}:
            return None
        if "reason" in parsed:
            reason = parsed["reason"]
            if not isinstance(reason, str) or not reason.strip():
                return None
            return {"type": "skip_notification", "reason": reason}
        return {"type": "skip_notification"}
    return None


def _unwrap_once(value: str) -> str | None:
    trimmed = value.strip()
    fence = _FENCED_BLOCK_RE.fullmatch(trimmed)
    if fence is not None:
        return fence.group(2).strip()
    escape_tag = _ESCAPE_TAG_RE.fullmatch(trimmed)
    if escape_tag is not None:
        return escape_tag.group(1).strip()
    if len(trimmed) >= 2 and trimmed.startswith("`") and trimmed.endswith("`") and "`" not in trimmed[1:-1]:
        return trimmed[1:-1].strip()
    if len(trimmed) >= 2 and trimmed.startswith('"') and trimmed.endswith('"'):
        try:
            decoded = json.loads(trimmed)
        except ValueError:
            return None
        if isinstance(decoded, str):
            return decoded.strip()
    return None


def parse_skip_notification_sentinel(text: str | None, *, allow_wrapped: bool = False) -> dict[str, Any] | None:
    """Match Codex 26.1120 AuIy.x3: :: SKIP_COMPLETION :: and skip_notification sentinels."""
    if not isinstance(text, str):
        return None
    unwrapped_cdata = re.fullmatch(r"<!\[CDATA\[([\s\S]*)\]\]>", text.strip())
    current = (unwrapped_cdata[1] if unwrapped_cdata else text).strip()
    matched = _match_skip_sentinel_literal(current)
    if matched is not None or not allow_wrapped:
        return matched
    for _ in range(4):
        inner = _unwrap_once(current)
        if inner is None or inner == current:
            break
        current = inner
        matched = _match_skip_sentinel_literal(current)
        if matched is not None:
            return matched
    return None


def completion_notification(
    *, status: str, last_agent_message: str | None, thread_source: str = "user",
    automation_kind: str | None = None, notification_policy: str | None = None,
    has_pending_continuation: bool = False, continuing_goal: bool = False,
) -> dict[str, Any]:
    heartbeat = heartbeat_assistant_message(last_agent_message, heartbeat=automation_kind == "heartbeat") if last_agent_message is not None else None
    decision = heartbeat["decision"] if heartbeat is not None else None
    if decision is None and automation_kind == "heartbeat" and status == "completed" and not (last_agent_message or "").strip():
        decision = "DONT_NOTIFY"
    if notification_policy == "failed_runs_only":
        decision = "DONT_NOTIFY" if status == "completed" else "NOTIFY"
    text = (heartbeat["notification_message"] or heartbeat["visible_text"]) if heartbeat is not None else last_agent_message
    sentinel = parse_skip_notification_sentinel(text, allow_wrapped=automation_kind is not None)
    skipped = sentinel is not None
    if decision is None and status == "completed" and skipped:
        decision = "DONT_NOTIFY"
    quiet = decision == "DONT_NOTIFY" or skipped and status == "completed"
    return {
        "thread_source": thread_source, "automation_kind": automation_kind,
        "automation_notification_decision": decision, "heartbeat_assistant_message": heartbeat,
        "last_agent_message": last_agent_message, "has_pending_continuation": has_pending_continuation,
        "eligible": thread_source not in {"aeon", "realtime_voice", "chatgpt_hidden", "dreaming"} and not has_pending_continuation,
        "body": None if quiet else text if not skipped and text and text.strip() else "MiniCode 已完成一个回合。",
        "should_mark_unread": decision == "NOTIFY" or decision != "DONT_NOTIFY" and not continuing_goal,
    }
