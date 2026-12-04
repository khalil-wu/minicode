"""Atomic Source score/authorization/coverage publication on the owning loop."""
from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass
from typing import Any


@dataclass(slots=True)
class _ToolStart:
    call_id: str
    index: int
    is_wrapper: bool
    parent_wrapper_index: int | None
    finished: bool = False


@dataclass(frozen=True)
class CachedScore:
    lag: int
    has_unscored_failure: bool
    js_executions: int
    oversized: bool
    action_risk: float | None
    authorization: Any
    sampled_at: int | None = None
    score_at_or_before_action: bool = False


class PendingScore:
    """Tracks whether an in-flight classification can still be reused by any active action."""

    def __init__(self, progress: "GuardianScoreProgress", index: int, max_lag: int) -> None:
        self.progress = progress
        self.index = index
        self.max_lag = max_lag

    def is_expired(self) -> bool:
        return (
            max(
                0,
                self.progress.latest_tool_call
                - self.index
                - self.progress.pending_discount(self.index),
            )
            > self.max_lag
        )

    async def expired(self) -> None:
        while not self.is_expired():
            version = self.progress._observation_version
            if self.is_expired():
                return
            await self.progress._wait_for_observation_change(version)


class GuardianScoreProgress:
    def __init__(self):
        self.latest_tool_call = 0
        self.latest_scored_tool_call = 0
        self.latest_failed_tool_call = 0
        self.score_index = 0
        self.js_executions = 0
        self.oversized = set()
        self.score = None
        self.sampled_at = None
        self.authorization = None
        self.starts: deque[_ToolStart] = deque(maxlen=256)
        self._observation_version = 0
        self._observation_waiters: set[asyncio.Future[None]] = set()
        self._score_version = 0
        self._score_waiters: set[asyncio.Future[None]] = set()

    def _notify_observations(self) -> None:
        self._observation_version += 1
        waiters = tuple(self._observation_waiters)
        self._observation_waiters.clear()
        for waiter in waiters:
            if not waiter.done():
                waiter.set_result(None)

    def _notify_scores(self) -> None:
        self._score_version += 1
        waiters = tuple(self._score_waiters)
        self._score_waiters.clear()
        for waiter in waiters:
            if not waiter.done():
                waiter.set_result(None)

    async def wait_for_score_change(self, seen_version: int) -> None:
        if self._score_version != seen_version:
            return
        loop = asyncio.get_running_loop()
        waiter: asyncio.Future[None] = loop.create_future()
        self._score_waiters.add(waiter)
        try:
            await waiter
        finally:
            self._score_waiters.discard(waiter)

    async def _wait_for_observation_change(self, seen_version: int) -> None:
        if self._observation_version != seen_version:
            return
        loop = asyncio.get_running_loop()
        waiter: asyncio.Future[None] = loop.create_future()
        self._observation_waiters.add(waiter)
        try:
            await waiter
        finally:
            self._observation_waiters.discard(waiter)

    def observe_js_execution(self) -> None:
        # Setup/reset calls must not consume the first JS execution allowance;
        # count JS execution attempts even when policy disables background scoring.
        self.js_executions += 1

    def observe(self, call_id, *, wrapper=False, parent_wrapper_call_id=None, is_js_execution=False):
        self.latest_tool_call += 1
        if is_js_execution:
            self.observe_js_execution()
        parent = (
            next(
                (
                    start.index
                    for start in reversed(self.starts)
                    if start.is_wrapper and start.call_id == parent_wrapper_call_id
                ),
                None,
            )
            if parent_wrapper_call_id is not None
            else None
        )
        self.starts.append(
            _ToolStart(
                call_id=call_id,
                index=self.latest_tool_call,
                is_wrapper=bool(wrapper),
                parent_wrapper_index=parent,
                finished=False,
            )
        )
        self._notify_observations()
        return self.latest_tool_call

    def invalidate(self, index):
        self.latest_failed_tool_call = max(self.latest_failed_tool_call, index)
        self._notify_scores()

    def mark_oversized(self, call_id, index):
        self.oversized.add(call_id)
        self.invalidate(index)

    def finish(self, call_id):
        self.oversized.discard(call_id)
        for start in reversed(self.starts):
            if start.call_id == call_id:
                start.finished = True
                break
        self._notify_observations()
        self._notify_scores()

    def pending_discount(self, index: int) -> int:
        return int(
            any(
                (not start.finished)
                and start.parent_wrapper_index is not None
                and start.parent_wrapper_index > index
                for start in self.starts
            )
        )

    def pending_score(self, index: int, max_lag: int) -> PendingScore:
        return PendingScore(self, index, max_lag)

    def publish(self, score, authorization, index, sampled_at):
        if self.sampled_at is not None and sampled_at <= self.sampled_at:
            return False
        self.score, self.authorization, self.sampled_at = score, authorization, sampled_at
        self.score_index = index
        self.latest_scored_tool_call = max(self.latest_scored_tool_call, index)
        self._notify_scores()
        return True

    def fail_closed(self, sampled_at):
        if self.sampled_at is None or sampled_at >= self.sampled_at:
            self.score, self.sampled_at = 1., sampled_at
            self._notify_scores()

    def clear_score(self) -> None:
        self.score = None
        self.sampled_at = None
        self._notify_scores()

    def inspect(self, call_id=None):
        start = (
            next((item for item in reversed(self.starts) if item.call_id == call_id), None)
            if call_id is not None
            else None
        )
        parent = start.parent_wrapper_index if start is not None else None
        discount = int(parent is not None and parent > self.latest_scored_tool_call)
        score_at_or_before_action = start is not None and self.score_index <= start.index
        return CachedScore(
            max(0, self.latest_tool_call - self.latest_scored_tool_call - discount),
            self.latest_failed_tool_call > self.latest_scored_tool_call,
            self.js_executions,
            call_id in self.oversized,
            self.score,
            self.authorization,
            sampled_at=self.sampled_at,
            score_at_or_before_action=score_at_or_before_action,
        )
