"""Keep terminal manager ownership separate from public conversation identity."""

from __future__ import annotations

from typing import Any


TERMINAL_LIFECYCLE_EVENT_TYPES = frozenset({
    "terminal.created", "terminal.list", "terminal.snapshot", "terminal.resized",
    "terminal.killed", "terminal.output", "terminal.exit",
})


def is_workspace_terminal_payload(payload: dict[str, Any]) -> bool:
    root = payload.get("workspace_root")
    return (
        payload.get("type") in TERMINAL_LIFECYCLE_EVENT_TYPES
        and payload.get("conversation_id") == ""
        and isinstance(root, str)
        and bool(root.strip())
    )


def _project_owner(fields: dict[str, Any]) -> dict[str, Any]:
    owner = fields.get("conversation_id")
    if isinstance(owner, str) and owner.startswith("workspace:"):
        root = owner[len("workspace:"):]
        if root:
            return {**fields, "conversation_id": "", "workspace_root": root}
    return fields


def project_terminal_wire_owner(payload: dict[str, Any]) -> dict[str, Any]:
    event_type = payload.get("type")
    terminal_receipt = event_type == "command.result" and str(payload.get("command") or "").startswith("terminal.")
    if event_type not in TERMINAL_LIFECYCLE_EVENT_TYPES and not terminal_receipt:
        return payload
    projected = _project_owner(payload)
    if terminal_receipt and isinstance(payload.get("data"), dict):
        details = _project_owner(payload["data"])
        if details is not payload["data"]:
            projected = {**projected, "data": details}
    if event_type == "terminal.list" and isinstance(payload.get("sessions"), list):
        projected = {**projected, "sessions": [
            _project_owner(item) if isinstance(item, dict) else item
            for item in payload["sessions"]
        ]}
    return projected
