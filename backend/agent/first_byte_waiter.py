"""Bounded provider-stream event acquisition."""

from __future__ import annotations

import asyncio
from contextvars import Context
from typing import Any

from backend.async_cleanup import cancel_and_drain, cancel_and_drain_receipt, cancel_and_retire


class ProviderStreamFailure(RuntimeError):
    """An exception raised by the provider iterator, not by loop processing."""

    def __init__(self, cause: Exception) -> None:
        super().__init__(str(cause))
        self.cause = cause


class ProviderSteerWake(Exception):
    """Raised when user steer input arrives while awaiting the next provider event."""


async def wait_for_provider_event(
    stream_iter: Any,
    *,
    timeout_seconds: float | None,
    cancel_event: asyncio.Event | None,
    owner: set[asyncio.Task[Any]],
    read_context: Context | None = None,
    steer_event: asyncio.Event | None = None,
) -> Any:
    """Wait for one provider event with bounded cancellation and steer wake."""
    event_task = asyncio.create_task(stream_iter.__anext__(), context=read_context)
    cancel_task = (
        asyncio.create_task(cancel_event.wait())
        if cancel_event is not None
        else None
    )
    steer_task = (
        asyncio.create_task(steer_event.wait())
        if steer_event is not None
        else None
    )
    wait_set: set[asyncio.Task[Any]] = {event_task}
    if cancel_task is not None:
        wait_set.add(cancel_task)
    if steer_task is not None:
        wait_set.add(steer_task)
    try:
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError
        if steer_event is not None and steer_event.is_set():
            raise ProviderSteerWake
        if timeout_seconds is not None and timeout_seconds <= 0:
            raise asyncio.TimeoutError
        done_tasks, _ = await asyncio.wait(
            wait_set,
            timeout=(
                None
                if timeout_seconds is None
                else max(0.0, float(timeout_seconds))
            ),
            return_when=asyncio.FIRST_COMPLETED,
        )
        if cancel_task is not None and cancel_task in done_tasks:
            raise asyncio.CancelledError
        if event_task in done_tasks:
            try:
                return event_task.result()
            except StopAsyncIteration:
                raise
            except Exception as exc:
                raise ProviderStreamFailure(exc) from exc
        if steer_task is not None and steer_task in done_tasks:
            raise ProviderSteerWake
        raise asyncio.TimeoutError
    finally:
        # Retain every watcher before the reader drain can be interrupted by
        # a host Task.cancel() after the cancellation event already fired.
        watchers = [
            task for task in (cancel_task, steer_task)
            if task is not None and not task.done()
        ]
        for task in watchers:
            cancel_and_retire(task, owner=owner)
        # Task.cancel() can interrupt asyncio.wait itself. The read belongs to
        # this waiter on every exit, including cancellation by the host task.
        await cancel_and_drain_receipt(
            [event_task],
            timeout=0.25,
            label="provider stream read",
            owner=owner,
        )
        if watchers:
            await cancel_and_drain(
                watchers,
                timeout=0.05,
                label="provider stream cancel watcher",
            )
