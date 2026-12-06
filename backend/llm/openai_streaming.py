from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from typing import Any

from backend.llm.base import ToolCallEvent

logger = logging.getLogger(__name__)


@dataclass
class _ToolCallSlot:
    id: str = ""
    name: str = ""
    argument_chars: int = 0
    pending_delta_chars: int = 0
    start_emitted: bool = False
    _arguments: str = ""
    _fragments: list[str] = field(default_factory=list)
    _last_complete_snapshot: str = ""
    _last_complete_value: dict[str, Any] | None = None
    _starts_object: bool | None = None
    _json_depth: int = 0
    _in_string: bool = False
    _escaped: bool = False

    @property
    def arguments(self) -> str:
        if self._fragments:
            self._arguments = "".join([self._arguments, *self._fragments])
            self._fragments.clear()
        return self._arguments

    def append_arguments(self, delta: str) -> None:
        if self._last_complete_snapshot:
            candidate = delta.strip()
            if candidate == self._last_complete_snapshot.strip():
                return
            if candidate.startswith("{") and candidate.endswith("}"):
                try:
                    if json.loads(candidate) == self._last_complete_value:
                        return
                except json.JSONDecodeError:
                    pass

        self._fragments.append(delta)
        self.argument_chars += len(delta)
        self.pending_delta_chars += len(delta)
        if self._starts_object is None:
            first = delta.lstrip()[:1]
            if first:
                self._starts_object = first == "{"
        if not self._starts_object:
            return

        # This only identifies a possible complete object; json.loads remains
        # the parser. Scan each new fragment once, keeping quotes/escapes across
        # boundaries so braces inside a long code string never reparse its prefix.
        for character in delta:
            if self._in_string:
                if self._escaped:
                    self._escaped = False
                elif character == "\\":
                    self._escaped = True
                elif character == '"':
                    self._in_string = False
            elif character == '"':
                self._in_string = True
            elif character in "{[":
                self._json_depth += 1
            elif character in "}]":
                self._json_depth -= 1
        if self._json_depth == 0 and not self._in_string and delta.rstrip().endswith("}"):
            snapshot = self.arguments
            try:
                value = json.loads(snapshot)
            except json.JSONDecodeError:
                return
            self._last_complete_snapshot = snapshot
            self._last_complete_value = value


class _ToolCallAccumulator:
    """Accumulates streamed tool-call deltas by stream index."""

    def __init__(self) -> None:
        self._slots: dict[str, _ToolCallSlot] = {}
        self._active_keys: dict[int, str] = {}
        # Slots that finished without both an id and a name. The caller must
        # fail the turn instead of running a partial batch: with two parallel
        # calls, dropping one silently executes half of what the model asked
        # for.
        self.dropped_incomplete: list[dict[str, Any]] = []

    def feed(self, tool_call: dict[str, Any], index: int) -> tuple[bool, str, _ToolCallSlot]:
        call_id = tool_call.get("id") or ""
        function = tool_call.get("function") or {}
        name = function.get("name") or ""
        key = self._active_keys.get(index, f"idx:{index}")

        existing = self._slots.get(key)
        if existing is not None:
            existing_id = str(existing.id or "")
            if call_id and existing_id and call_id != existing_id:
                key = f"idx:{index}:{call_id}"

        if key not in self._slots:
            self._slots[key] = _ToolCallSlot(id=call_id, name=name)
        self._active_keys[index] = key

        slot = self._slots[key]
        if call_id:
            slot.id = call_id
        if name:
            if not slot.name:
                slot.name = name
            elif name == slot.name:
                pass
            elif name.startswith(slot.name):
                slot.name = name
            elif not slot.arguments:
                # Some OpenAI-compatible gateways stream function.name in pieces
                # across deltas on the same index (with or without repeating id).
                slot.name = f"{slot.name}{name}"
        argument_delta = str(function.get("arguments") or "")
        if argument_delta:
            # A complete JSON snapshot is not a lifecycle boundary. Keep
            # accepting fragments until the provider commits the tool batch;
            # suppress only the existing exact/same-value gateway replay.
            slot.append_arguments(argument_delta)

        # Some OpenAI-compatible providers split id and function.name across
        # separate deltas. Emit START exactly once when both fields first
        # become available, rather than tying it to slot creation.
        should_start = bool(
            slot.id
            and slot.name
            and not slot.start_emitted
        )
        if should_start:
            slot.start_emitted = True
        return should_start, key, slot

    def finalize(self) -> list[ToolCallEvent]:
        events: list[ToolCallEvent] = []
        self.dropped_incomplete = []
        for key, slot in self._slots.items():
            call_id = str(slot.id or "").strip()
            name = str(slot.name or "").strip()
            raw_args = slot.arguments
            raw_arg_len = len(raw_args)
            if not call_id or not name:
                logger.warning(
                    "Incomplete streamed tool call key=%s has_id=%s has_name=%s raw_arg_len=%d",
                    key,
                    bool(call_id),
                    bool(name),
                    raw_arg_len,
                )
                self.dropped_incomplete.append(
                    {
                        "key": key,
                        "has_id": bool(call_id),
                        "has_name": bool(name),
                        "raw_arg_len": raw_arg_len,
                    }
                )
                continue
            parse_status = "ok"
            try:
                arguments = json.loads(raw_args or "{}")
            except (json.JSONDecodeError, TypeError):
                from backend.llm.json_repair import repair_tool_json

                arguments = repair_tool_json(raw_args) or {"_raw": raw_args}
                parse_status = "repaired" if "_raw" not in arguments else "raw"
            if not isinstance(arguments, dict):
                arguments = {"value": arguments}
                parse_status = "wrapped"
            log = logger.warning if name and not arguments else logger.debug
            log(
                "Finalized streamed tool call key=%s id=%s name=%s raw_arg_len=%d parse_status=%s",
                key,
                call_id,
                name,
                raw_arg_len,
                parse_status,
            )
            events.append(ToolCallEvent(
                id=call_id,
                name=name,
                arguments=arguments,
                arguments_repaired=parse_status != "ok",
            ))
        return events
