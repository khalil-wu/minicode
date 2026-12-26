from __future__ import annotations

from collections import deque
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any

from backend.agent.message import AgentEvent, UserCommand


@dataclass
class PendingInterrupts:
    """Same target, one cancellation, independent durable command receipts."""
    waiting: deque[tuple[UserCommand, str, int]]
    confirmed_ids: set[str] = field(default_factory=set)

    def confirm_waiting(self) -> None:
        # Equivalent to taking pending_interrupts on TurnComplete/TurnAborted
        # in bespoke_event_handling.rs. Later requests must validate afresh.
        self.confirmed_ids.update(command_id for _, command_id, _ in self.waiting if command_id)


pending_interrupts: ContextVar[PendingInterrupts | None] = ContextVar("pending_interrupts", default=None)


async def emit_command_error(
    session: Any,
    command: str,
    error: AgentEvent | BaseException | str,
    *,
    data: dict[str, Any] | None = None,
) -> None:
    details = dict(data or {})
    if isinstance(error, AgentEvent):
        message = str(error.data.get("message") or "Command failed")
        for key in ("error_type", "error_code", "recoverable", "provider_error_type"):
            if key in error.data:
                details.setdefault(key, error.data[key])
    else:
        message = str(error) or "Command failed"
    await session.send_event(
        AgentEvent.command_result(
            command,
            message,
            level="error",
            data=details or None,
        )
    )
