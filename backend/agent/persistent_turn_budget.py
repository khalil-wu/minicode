"""Desktop 49173, codex_core::context::world_state::persistent_mode.

PersistentTurnBudgetState::new substitutes the UTC deadline. Its render_diff
compares the turn and instructions separately from the rendered deadline.
This is model-facing context. It never changes the host's execution limits.
"""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import json
import logging
from typing import Any

from backend.llm.base import LLMMessage
from backend.tools.sleep_tool import format_current_time_reminder


SECTION = "persistent_turn_budget"
KIND = "persistent_mode.turn_budget"
REMOVAL = "The previous reasoning budget and deadline no longer apply."


@dataclass(frozen=True, slots=True)
class PersistentTurnBudgetState:
    turn_id: str
    instructions: str
    deadline: str

    @property
    def block(self) -> str:
        return f"<developer_instructions>{self.instructions}</developer_instructions>\n\n{self.deadline}"

    def snapshot(self) -> dict[str, str]:
        # WorldStateHash::from_json([turn_id, instructions]) and the raw
        # rendered deadline are independent of the developer message wrapper.
        text = json.dumps([self.turn_id, self.instructions], ensure_ascii=False, separators=(",", ":"))
        return {"instructions": hashlib.sha1(text.encode()).hexdigest(),
                "deadline": hashlib.sha1(self.deadline.encode()).hexdigest()}


def render_diff(current: PersistentTurnBudgetState | None,
                previous: Mapping[str, Any] | None) -> tuple[dict[str, str], LLMMessage | None]:
    snapshot = current.snapshot() if current else {}
    previous = previous if isinstance(previous, Mapping) else {}
    if previous == snapshot:
        return snapshot, None
    if current is None:
        body = REMOVAL
    elif previous.get("instructions") == snapshot["instructions"]:
        body = (f"<developer_instructions>{current.deadline} This replaces the previous task deadline."
                "</developer_instructions>")
    else:
        body = current.block
    return snapshot, LLMMessage(role="developer", content=body, content_kind=KIND, private_model_only=True,
        content_metadata={"provenance": {"type": "harness", "hook": False}})


@dataclass(slots=True)
class PersistentTurnClock:
    """One turn's original clock and latest reminder anchor, shared by its sampling steps."""

    turn_id: str
    started_at: datetime | None
    refreshed_at: datetime | None = None
    sampled_before_input: bool = False

    async def sample(self, context, interval: int | None, *, before_input: bool = False) -> None:
        # The initial developer delta can be recorded before user admission.
        # Reuse that external clock read for the following inference, including
        # when the nonfatal clock policy suppressed an unavailable timestamp.
        if before_input:
            if self.started_at is not None or self.sampled_before_input:
                return
        elif self.sampled_before_input:
            self.sampled_before_input = False
            return
        elif self.started_at is not None and not interval:
            return
        run = context.run_context
        provider = getattr(run, "time_provider", None)
        try:
            if provider is not None:
                now = await provider.current_time(context.conversation_id or context.session_id)
                if isinstance(now, (float, int)) and not isinstance(now, bool):
                    now = datetime.fromtimestamp(now, timezone.utc)
                if not isinstance(now, datetime):
                    raise ValueError("unsupported current time from clock provider")
                if now.tzinfo is None:
                    now = now.replace(tzinfo=timezone.utc)
            elif getattr(run, "clock_source", None) == "external":
                raise RuntimeError("external clock source requested but no time provider is bound")
            else:
                now = datetime.now(timezone.utc)
        except Exception:
            if not getattr(run, "nonfatal_clock_read_errors", False):
                raise
            self.sampled_before_input = before_input
            logging.getLogger(__name__).warning("Failed to read the persistent turn reminder clock")
            return
        self.sampled_before_input = before_input
        if self.started_at is None:
            self.started_at = now
        elif interval and now - (self.refreshed_at or self.started_at) >= timedelta(seconds=interval):
            self.refreshed_at = now

    def resolve(self, budget: Mapping[str, Any]) -> PersistentTurnBudgetState | None:
        if self.started_at is None:
            return None
        anchor = self.refreshed_at if budget.get("refresh_interval_seconds") else None
        deadline = (anchor or self.started_at) + timedelta(seconds=budget["budget_seconds"])
        formatted, _ = format_current_time_reminder(deadline)
        return PersistentTurnBudgetState(self.turn_id, budget["instructions"],
            budget["deadline_template"].replace("{{ deadline }}", formatted))
