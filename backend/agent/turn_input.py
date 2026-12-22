"""Turn-local user input queue.

This module owns the small, deterministic boundary between a WebSocket session
and a running agent turn.  A message promoted with ``steer`` is no longer
implemented by cancelling the whole run; it is delivered at the next safe
agent boundary (after the current provider/tool round).

The queue intentionally stores the original command so an input that arrives
too late can be restored to the normal follow-up queue without losing
attachments or message identifiers.
"""

from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, replace
from enum import Enum
import json
from threading import RLock
from time import time
from typing import Any, Literal

from backend.agent.message import UserCommand

_ASYNC_QUESTION_REPLY_OPEN = "<send_user_message_question_reply>"
_ASYNC_QUESTION_REPLY_CLOSE = "</send_user_message_question_reply>"
_MAX_ASYNC_QUESTION_BYTES = 512


def _truncate_utf8_bytes(value: str, max_bytes: int) -> str:
    if len(value.encode("utf-8")) <= max_bytes:
        return value
    chunks: list[str] = []
    byte_count = 0
    for ch in value:
        encoded_len = len(ch.encode("utf-8"))
        if byte_count + encoded_len > max_bytes:
            break
        chunks.append(ch)
        byte_count += encoded_len
    return "".join(chunks)


def format_async_question_reply_content(content: str, async_request_id: str) -> str:
    """Preserve or attach stable async question identity for raw WS plain-text submissions."""
    request_id = async_request_id.strip()
    if not request_id or not content:
        return content
    if _ASYNC_QUESTION_REPLY_OPEN in content and _ASYNC_QUESTION_REPLY_CLOSE in content:
        return content
    if "\n" in content:
        raw_question, raw_answer = content.split("\n", 1)
    else:
        raw_question, raw_answer = "", content
    question = _truncate_utf8_bytes(raw_question, _MAX_ASYNC_QUESTION_BYTES).replace("\r", " ").replace("\n", " ")
    answer = raw_answer.strip() or raw_answer
    question_item_id = json.dumps(
        ["request_user_input_async", request_id, 0],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    if len(question_item_id.encode("utf-8")) > _MAX_ASYNC_QUESTION_BYTES:
        return f"> {question}\n\n{answer}" if question else answer
    payload = json.dumps(
        [{
            "answer": answer,
            "question": question,
            "questionItemId": question_item_id,
        }],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return f"{_ASYNC_QUESTION_REPLY_OPEN}\n{payload}\n{_ASYNC_QUESTION_REPLY_CLOSE}"


TurnInputMode = Literal["steer"]


@dataclass
class ScheduledInputCommand(UserCommand):
    """An actual scheduler input, never constructed by the public WS parser."""

    turn_trigger: str = ""
    public_content: str = ""
    task_id: str = ""
    scheduled_run_id: str = ""


@dataclass
class RealtimeDelegationCommand(UserCommand):
    """Host-admitted realtime delegation keeping wrapped model input separate from transcript."""

    public_content: str = ""


def user_input_origin_from_trigger(trigger: str | None) -> Literal["user", "heartbeat"]:
    """Match Source UserInputOrigin for one host-admitted input."""
    return "heartbeat" if trigger == "automation_heartbeat_scheduled" else "user"


class MailboxDeliveryPhase(str, Enum):
    """Which turn may consume newly arrived coordination messages."""

    CURRENT_TURN = "current_turn"
    NEXT_TURN = "next_turn"
    SEALED = "sealed"


@dataclass(frozen=True)
class TurnInput:
    mode: TurnInputMode
    content: str
    message_id: str
    user_message_id: str
    attachments: tuple[dict[str, Any], ...]
    selected_skills: tuple[dict[str, str], ...]
    selected_plugins: tuple[dict[str, str], ...]
    target_message_id: str
    original_command: Any
    queued_at_ms: int
    input_origin: Literal["user", "heartbeat"] = "user"
    preceding_response_items: tuple[dict[str, Any], ...] = ()

    @classmethod
    def from_command(
        cls,
        command: Any,
        *,
        mode: TurnInputMode = "steer",
        target_message_id: str = "",
    ) -> "TurnInput":
        data = getattr(command, "data", {})
        if not isinstance(data, dict):
            data = {}
        raw_attachments = [
            dict(item)
            for item in (data.get("attachments") or [])
            if isinstance(item, dict)
        ]
        conv_id = str(data.get("conversation_id") or "").strip()
        if conv_id and raw_attachments:
            from backend.attachments.materializer import materialize_conversation_attachments

            raw_attachments = materialize_conversation_attachments(
                raw_attachments,
                conversation_id=conv_id,
                workspace_root=str(data.get("workspace_root") or ""),
            )
        attachments = tuple(raw_attachments)
        selected_skills = tuple(
            {
                "name": str(item.get("name") or "").strip(),
                "path": str(item.get("path") or "").strip(),
            }
            for item in (data.get("skills") or [])
            if isinstance(item, dict)
            and str(item.get("name") or "").strip()
            and str(item.get("path") or "").strip()
        )
        selected_plugins = tuple(
            {
                "config_name": str(
                    item.get("config_name")
                    or item.get("name")
                    or ""
                ).strip(),
                "path": str(item.get("path") or "").strip(),
            }
            for item in (data.get("plugins") or [])
            if isinstance(item, dict)
            and (
                str(item.get("config_name") or item.get("name") or "").strip()
                or str(item.get("path") or "").strip().startswith("plugin://")
            )
        )
        raw_content = str(data.get("content") or "")
        async_request_id = str(data.get("async_request_id") or "").strip()
        return cls(
            mode=mode,
            content=format_async_question_reply_content(raw_content, async_request_id),
            message_id=str(data.get("assistant_message_id") or "").strip(),
            user_message_id=str(data.get("user_message_id") or "").strip(),
            attachments=attachments,
            selected_skills=selected_skills,
            selected_plugins=selected_plugins,
            target_message_id=str(target_message_id or "").strip(),
            original_command=command,
            queued_at_ms=int(time() * 1000),
            input_origin=(user_input_origin_from_trigger(command.turn_trigger)
                if isinstance(command, ScheduledInputCommand) else "user"),
        )


class TurnInputQueue:
    """Atomic owner for turn-local input and mailbox delivery phase.

    A conversation keeps one instance for the lifetime of its active turn.
    Final answer commit moves mailbox delivery to ``NEXT_TURN`` before the
    visible terminal event is published, so a late child result cannot extend
    an answer the user has already seen.
    """

    def __init__(self) -> None:
        # session/input_queue.rs stores UserInput and ResponseItem in one FIFO.
        # Only UserInput interrupts a provider stream or becomes a follow-up.
        self._steering: deque[TurnInput | dict[str, Any]] = deque()
        self._message_board_notifications: deque[str] = deque()
        self._phase = MailboxDeliveryPhase.CURRENT_TURN
        self._turn_id = ""
        self._turn_epoch = 0
        self._activity_seq = 0
        self._activity_waiters: set[
            tuple[asyncio.AbstractEventLoop, asyncio.Event]
        ] = set()
        self._steer_waiters: set[
            tuple[asyncio.AbstractEventLoop, asyncio.Event]
        ] = set()
        self._lock = RLock()

    def _notify_activity_waiters(
        self,
        waiters: tuple[tuple[asyncio.AbstractEventLoop, asyncio.Event], ...],
    ) -> None:
        for loop, event in waiters:
            try:
                loop.call_soon_threadsafe(event.set)
            except RuntimeError:
                # The owning turn/event loop was already sealed.  The waiter
                # removes itself in its finally block.
                continue

    def activity_cursor(self) -> int:
        """Return the monotonic steer-enqueue sequence."""

        with self._lock:
            return self._activity_seq

    async def wait_for_activity(
        self,
        *,
        after_seq: int,
        timeout: float,
    ) -> bool:
        """Wait for user steer input without consuming it.

        Activity observers wake on new user input without consuming it; the
        normal turn-boundary consumer remains authoritative. The loop/event
        pair keeps the synchronous WebSocket enqueue path thread-safe.
        """

        cursor = max(0, int(after_seq))
        loop = asyncio.get_running_loop()
        event = asyncio.Event()
        waiter = (loop, event)
        with self._lock:
            if self._activity_seq > cursor:
                return True
            self._activity_waiters.add(waiter)
        try:
            await asyncio.wait_for(event.wait(), timeout=max(0.0, float(timeout)))
            with self._lock:
                return self._activity_seq > cursor
        except asyncio.TimeoutError:
            return False
        finally:
            with self._lock:
                self._activity_waiters.discard(waiter)

    @contextmanager
    def steer_wake_event(self) -> Iterator[asyncio.Event]:
        """Yield an event set when explicit steer input becomes available."""

        loop = asyncio.get_running_loop()
        event = asyncio.Event()
        waiter = (loop, event)
        with self._lock:
            if self._phase is MailboxDeliveryPhase.CURRENT_TURN and any(
                isinstance(queued, TurnInput) and queued.input_origin != "heartbeat" for queued in self._steering
            ):
                event.set()
            self._steer_waiters.add(waiter)
        try:
            yield event
        finally:
            with self._lock:
                self._steer_waiters.discard(waiter)

    @property
    def sealed(self) -> bool:
        with self._lock:
            return self._phase is MailboxDeliveryPhase.SEALED

    @property
    def mailbox_phase(self) -> MailboxDeliveryPhase:
        with self._lock:
            return self._phase

    @property
    def turn_epoch(self) -> int:
        with self._lock:
            return self._turn_epoch

    @property
    def turn_id(self) -> str:
        with self._lock:
            return self._turn_id

    def begin_turn(self, turn_id: str) -> int:
        """Bind this owner to one active turn and return its epoch.

        Every call marks a turn beginning, so current-turn mailbox delivery is
        always (re)opened.  Re-registering the same run keeps the epoch stable;
        a different run advances it.
        """
        normalized = str(turn_id or "").strip()
        with self._lock:
            self._message_board_notifications.clear()
            same_run = (
                bool(normalized)
                and normalized == self._turn_id
                and self._phase is not MailboxDeliveryPhase.SEALED
            )
            if not same_run:
                self._steering = deque(self.snapshot())
                self._turn_epoch += 1
                self._turn_id = normalized
            # Reopening belongs here rather than in a separate entry point: a
            # persistent teammate reuses one run id for every turn, so the
            # NEXT_TURN phase left behind by the previous turn's committed
            # answer would otherwise latch ``mailbox_deliverable`` False for the
            # rest of the process and starve the teammate permanently.  This is
            # the same invariant Codex gets from building a fresh per-turn
            # TurnState whose phase defaults to CurrentTurn.
            self._phase = MailboxDeliveryPhase.CURRENT_TURN
            return self._turn_epoch

    def defer_mailbox_to_next_turn(self, turn_id: str = "", *, has_trigger_turn_mail: bool = False) -> bool:
        """A final item defers queue-only mail while explicit input stays current."""
        with self._lock:
            if self._steering or has_trigger_turn_mail:
                return False
            return self.finish_turn(turn_id)

    def finish_turn(self, turn_id: str = "") -> bool:
        """Close mailbox delivery and retain pending user commands for cleanup."""
        normalized = str(turn_id or "").strip()
        with self._lock:
            if normalized and self._turn_id and normalized != self._turn_id:
                return False
            if self._phase is not MailboxDeliveryPhase.CURRENT_TURN:
                return False
            self._phase = MailboxDeliveryPhase.NEXT_TURN
            return True

    def accept_mailbox_delivery_for_current_turn(self, turn_id: str) -> bool:
        """A completed tool-call item reopens mail for this same active turn."""
        with self._lock:
            if self._phase is MailboxDeliveryPhase.SEALED or self._turn_id != turn_id:
                return False
            self._phase = MailboxDeliveryPhase.CURRENT_TURN
            return True

    def mailbox_deliverable(self, turn_id: str = "") -> bool:
        normalized = str(turn_id or "").strip()
        with self._lock:
            return bool(
                self._phase is MailboxDeliveryPhase.CURRENT_TURN
                and (not normalized or not self._turn_id or normalized == self._turn_id)
            )

    def inject_response_item(self, item: dict[str, Any], *, expected_turn_id: str) -> bool:
        """Queue a host-created ResponseItem without admitting another user prompt."""
        with self._lock:
            if not expected_turn_id or self._phase is MailboxDeliveryPhase.SEALED or self._turn_id != expected_turn_id:
                return False
            self._steering.append(dict(item))
            self._phase = MailboxDeliveryPhase.CURRENT_TURN
            self._activity_seq += 1
            waiters = tuple(self._activity_waiters)
        self._notify_activity_waiters(waiters)
        return True

    def pending_response_items(self) -> tuple[dict[str, Any], ...]:
        """Include pending items in checkpoints even when a turn is interrupted."""
        with self._lock:
            return tuple(dict(item) for item in self._steering if isinstance(item, dict))

    def take_response_items(self) -> tuple[dict[str, Any], ...]:
        """Consume only the contiguous response items up to the next user input."""
        with self._lock:
            if self._phase is not MailboxDeliveryPhase.CURRENT_TURN:
                return ()
            items = []
            while self._steering and isinstance(self._steering[0], dict):
                items.append(self._steering.popleft())
            return tuple(items)

    def deliver_message_board_notification(self, content: str, *, expected_turn_id: str) -> bool:
        """Source contextual fragment: never reopen a phase or queue for a later turn."""
        with self._lock:
            if self._phase is not MailboxDeliveryPhase.CURRENT_TURN or self._turn_id != expected_turn_id:
                return False
            self._message_board_notifications.append(content)
            self._activity_seq += 1
            waiters = tuple(self._activity_waiters)
        self._notify_activity_waiters(waiters)
        return True

    def has_message_board_notifications(self) -> bool:
        with self._lock:
            return bool(self._message_board_notifications)

    def take_message_board_notifications(self) -> tuple[str, ...]:
        with self._lock:
            if self._phase is not MailboxDeliveryPhase.CURRENT_TURN:
                return ()
            notices = tuple(self._message_board_notifications)
            self._message_board_notifications.clear()
            return notices

    def phase_snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "turn_id": self._turn_id,
                "turn_epoch": self._turn_epoch,
                "mailbox_phase": self._phase.value,
                "pending_steer_count": len(self.snapshot()),
            }

    def enqueue_command(
        self,
        command: Any,
        *,
        mode: TurnInputMode = "steer",
        target_message_id: str = "",
        before_publish: Callable[[TurnInput], bool | None] | None = None,
        expected_turn_id: str | None = None,
    ) -> TurnInput | None:
        waiters: tuple[tuple[asyncio.AbstractEventLoop, asyncio.Event], ...] = ()
        with self._lock:
            if self._phase is MailboxDeliveryPhase.SEALED:
                return None
            if expected_turn_id is not None and (not expected_turn_id or expected_turn_id != self._turn_id):
                return None
            item = TurnInput.from_command(
                command,
                mode=mode,
                target_message_id=target_message_id,
            )
            if (
                not item.content.strip()
                and not item.attachments
                and not item.selected_skills
                and not item.selected_plugins
            ):
                return None
            if before_publish is not None and before_publish(item) is False:
                return None
            self._steering.append(item)
            # Source pending UserInput reopens mailbox delivery on the same
            # active Regular turn; NEXT_TURN alone only defers late mail.
            self._phase = MailboxDeliveryPhase.CURRENT_TURN
            self._activity_seq += 1
            waiters = tuple(self._activity_waiters)
            steer_waiters = tuple(self._steer_waiters) if item.input_origin != "heartbeat" else ()
        self._notify_activity_waiters(waiters)
        if steer_waiters:
            self._notify_activity_waiters(steer_waiters)
        return item

    def pop_steer(self) -> TurnInput | None:
        with self._lock:
            if self._phase is not MailboxDeliveryPhase.CURRENT_TURN or not self._steering:
                return None
            # Shell output alone must leave a running provider request intact.
            # If a real steer follows, admit the earlier items before its text.
            if not any(isinstance(item, TurnInput) for item in self._steering):
                return None
            preceding = self.take_response_items()
            item = self._steering.popleft()
            assert isinstance(item, TurnInput)
            return replace(item, preceding_response_items=preceding) if preceding else item

    def try_begin_interrupt_if_no_pending(
        self,
        expected_turn_id: str,
        *,
        has_pending_mailbox: Callable[[], bool] | None = None,
        has_other_pending: Callable[[], bool] | None = None,
    ) -> bool:
        """Atomically seal this turn queue and permit abort iff no input/mailbox is queued."""
        normalized = str(expected_turn_id or "").strip()
        if not normalized:
            return False
        with self._lock:
            if self._phase is MailboxDeliveryPhase.SEALED:
                return False
            if self._turn_id and self._turn_id != normalized:
                return False
            if self._steering or self._message_board_notifications:
                return False
            if callable(has_other_pending) and has_other_pending():
                return False
            if callable(has_pending_mailbox) and has_pending_mailbox():
                return False
            self._phase = MailboxDeliveryPhase.SEALED
            return True

    def pending_count(self) -> int:
        with self._lock:
            return len(self._steering)

    def snapshot(self) -> tuple[TurnInput, ...]:
        """Return the current FIFO contents without consuming the queue.

        Session restore uses this canonical view so a promoted steer remains
        visible across a renderer reload before the agent reaches its next safe
        consumption boundary.
        """
        with self._lock:
            return tuple(item for item in self._steering if isinstance(item, TurnInput))

    def seal_and_drain_commands(self) -> list[Any]:
        """Close the epoch and return unconsumed commands in FIFO order."""
        with self._lock:
            self._phase = MailboxDeliveryPhase.SEALED
            self._message_board_notifications.clear()
            commands = [item.original_command for item in self.snapshot()]
            self._steering = deque(self.pending_response_items())
            return commands
