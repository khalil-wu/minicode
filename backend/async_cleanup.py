"""Cleanup primitives for user-facing cancellation paths."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass
from threading import Event
from typing import Any

logger = logging.getLogger(__name__)
CANCELLATION_DRAIN_TIMEOUT_SECONDS = 5.0
# Strong-reference owner for cancellation-resistant cleanup tasks that outlive
# bounded drain deadlines when callers do not supply an explicit owner set.
_RETAINED_BACKGROUND_TASKS: set[asyncio.Task[Any]] = set()


async def to_thread_cancel_safe(func: Any, /, *args: Any, **kwargs: Any) -> Any:
    """Keep ownership of a blocking operation until its worker has finished."""
    inner = asyncio.create_task(asyncio.to_thread(func, *args, **kwargs))
    return await _await_thread(inner)


async def to_thread_cancellable(func: Callable[[Callable[[], None]], Any]) -> Any:
    """Give a long-running worker a cancellation check and wait for it to stop."""
    stop = Event()

    def check_cancelled() -> None:
        if stop.is_set():
            raise asyncio.CancelledError

    inner = asyncio.create_task(asyncio.to_thread(func, check_cancelled))
    return await _await_thread(inner, stop)


async def _await_thread(inner: asyncio.Task[Any], stop: Event | None = None) -> Any:
    try:
        return await asyncio.shield(inner)
    except asyncio.CancelledError:
        if stop is not None:
            stop.set()
        while not inner.done():
            try:
                await asyncio.shield(inner)
            except asyncio.CancelledError:
                continue
            except Exception:
                # Awaiting a failed worker means it has settled. Consume that
                # result below and keep the original cancellation outcome.
                break
        try:
            inner.result()
        except BaseException:
            # Cancellation remains the caller's outcome; consume the worker
            # failure only after it can no longer mutate owned state.
            pass
        raise


async def to_thread_cancel_safe_settled(func: Any, /, *args: Any, **kwargs: Any) -> tuple[bool, Any]:
    """Run ``func`` in a worker thread and always wait for settlement.

    Returns ``(False, value)`` on normal completion. If cancelled while waiting,
    continues shielding until the worker settles, then returns ``(True, value)``
    if the worker succeeded, or re-raises ``asyncio.CancelledError`` if it failed.
    """
    inner = asyncio.create_task(asyncio.to_thread(func, *args, **kwargs))
    try:
        return False, await asyncio.shield(inner)
    except asyncio.CancelledError:
        while not inner.done():
            try:
                await asyncio.shield(inner)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        try:
            value = inner.result()
        except BaseException:
            raise asyncio.CancelledError from None
        return True, value


@dataclass(frozen=True, slots=True)
class CleanupReceipt:
    """Durable-shaped evidence for one cancellation/cleanup attempt.

    ``pending`` is intentionally explicit: a caller may publish a terminal
    run outcome after the cleanup deadline, but it must retain ownership and
    expose that cleanup is still outstanding.
    """

    requested: bool
    acknowledged: bool
    completed: bool
    timed_out: bool
    pending: int

    def to_evidence(self, *, resource_kind: str, resource_id: str, reason: str) -> dict[str, Any]:
        return {
            "resource_kind": str(resource_kind or "task"),
            "resource_id": str(resource_id or ""),
            "reason": str(reason or "cleanup"),
            "requested": self.requested,
            "acknowledged": self.acknowledged,
            "completed": self.completed,
            "timed_out": self.timed_out,
            "pending": self.pending,
        }


async def cancel_and_drain_receipt(
    tasks: Iterable[asyncio.Task[Any]],
    *,
    timeout: float | None,
    label: str,
    owner: set[asyncio.Task[Any]] | None = None,
) -> CleanupReceipt:
    """Cancel tasks once and return bounded, machine-readable cleanup evidence."""
    deadline = time.monotonic() + (
        CANCELLATION_DRAIN_TIMEOUT_SECONDS if timeout is None else max(0.0, timeout)
    )
    task_set = {
        task
        for task in tasks
        if task is not asyncio.current_task() and not task.done()
    }
    if owner is not None:
        for task in task_set:
            retain_cleanup_task(task, owner)
    pending = await cancel_and_drain(task_set, timeout=max(0.0, deadline - time.monotonic()), label=label)
    return CleanupReceipt(
        requested=bool(task_set),
        acknowledged=bool(task_set) and len(pending) < len(task_set),
        completed=not pending,
        timed_out=bool(pending),
        pending=len(pending),
    )


def _consume_task_result(task: asyncio.Task[Any]) -> None:
    try:
        task.result()
    except (asyncio.CancelledError, Exception):
        pass


def retain_cleanup_task(task: asyncio.Task[Any], owner: set[asyncio.Task[Any]]) -> None:
    """Keep a cancellation-resistant task owned until it really settles."""
    owner.add(task)

    def settled(completed: asyncio.Task[Any]) -> None:
        owner.discard(completed)
        _consume_task_result(completed)

    task.add_done_callback(settled)


def cancel_and_retire(
    task: asyncio.Task[Any] | None,
    *,
    owner: set[asyncio.Task[Any]],
) -> None:
    """Cancel one task without blocking the user-facing transition.

    Workspace/conversation switches cannot wait for cancellation-resistant
    background initialization, but the session must keep owning the task until
    it really settles.  Retired tasks therefore remain in ``owner`` for
    shutdown accounting, and their terminal result is always consumed so a
    late failure cannot become an unobserved task exception.
    """

    if task is None:
        return
    if task.done():
        _consume_task_result(task)
        owner.discard(task)
        return

    cancelling = getattr(task, "cancelling", None)
    if not callable(cancelling) or cancelling() <= 0:
        task.cancel()
    owner.add(task)

    def settled(completed: asyncio.Task[Any]) -> None:
        owner.discard(completed)
        _consume_task_result(completed)

    task.add_done_callback(settled)


async def cancel_and_drain(
    tasks: Iterable[asyncio.Task[Any]],
    *,
    timeout: float | None,
    label: str,
) -> set[asyncio.Task[Any]]:
    """Cancel tasks and wait for cleanup behind a hard lifecycle bound."""
    current = asyncio.current_task()
    pending = {task for task in tasks if task is not current and not task.done()}
    for task in pending:
        # Cancellation owners commonly signal the task before entering the
        # bounded drain.  Calling ``cancel()`` again while the task is already
        # handling its first ``CancelledError`` can interrupt its terminal
        # commit/finally block and leave the user-visible run without DONE.
        cancelling = getattr(task, "cancelling", None)
        if callable(cancelling) and cancelling() > 0:
            continue
        task.cancel()
    if not pending:
        return set()
    effective_timeout = (
        CANCELLATION_DRAIN_TIMEOUT_SECONDS
        if timeout is None
        else max(0.0, timeout)
    )
    done: set[asyncio.Task[Any]] = set()
    still_pending: set[asyncio.Task[Any]] = set(pending)
    try:
        done, still_pending = await asyncio.wait(pending, timeout=effective_timeout)
    finally:
        for task in pending:
            if task.done():
                _consume_task_result(task)
            else:
                task.add_done_callback(_consume_task_result)
    if still_pending:
        logger.warning("Timed out draining %s (%d task(s) still pending)", label, len(still_pending))
    return still_pending


async def cancel_and_drain_to_completion(
    tasks: Iterable[asyncio.Task[Any]],
    *,
    timeout: float | None,
    label: str,
) -> set[asyncio.Task[Any]]:
    """Cancel side-effecting tasks behind a hard deadline.

    Ownership is retained in ``_RETAINED_BACKGROUND_TASKS`` after the deadline
    so in-flight cleanup tasks cannot be garbage-collected mid-teardown.
    """
    owned = {
        task
        for task in tasks
        if task is not asyncio.current_task() and not task.done()
    }
    receipt = await cancel_and_drain_receipt(
        owned,
        timeout=timeout,
        label=label,
        owner=_RETAINED_BACKGROUND_TASKS,
    )
    if receipt.timed_out:
        logger.warning(
            "Cleanup deadline reached for %s; retaining %d task(s) asynchronously",
            label,
            receipt.pending,
        )
    return {
        task
        for task in owned
        if task is not asyncio.current_task() and not task.done()
    }


async def await_with_deadline(
    awaitable: Any,
    *,
    timeout: float,
    label: str,
    owner: set[Any] | None = None,
) -> bool:
    """Wait for cleanup without losing ownership after the deadline.

    A timeout on an async wrapper around ``asyncio.to_thread`` cannot stop the
    worker thread.  Cancelling only the wrapper therefore creates an unowned
    writer that can mutate a replay/checkpoint file after the caller has moved
    on.  Callers that own the side effect pass their lifecycle set here; the
    task is then left running and retained until it really settles.  The old
    cancellation behavior remains for short-lived callers with no owner.
    """
    task = asyncio.ensure_future(awaitable)
    if task.done():
        try:
            task.result()
        except asyncio.CancelledError:
            return False
        except Exception:
            logger.warning("Failed while awaiting %s", label, exc_info=True)
            return False
        return True

    try:
        # Shield keeps an outer command cancellation from accidentally
        # converting this helper into an unowned provider/resource task. The
        # explicit cancellation below is reserved for this helper's own
        # deadline, where retaining the child would violate the cleanup
        # contract.
        await asyncio.wait_for(
            asyncio.shield(task),
            timeout=max(0.0, timeout),
        )
    except asyncio.TimeoutError:
        if owner is not None:
            retain_cleanup_task(task, owner)
        else:
            task.cancel()
            task.add_done_callback(_consume_task_result)
        logger.warning("Timed out awaiting %s", label)
        return False
    except asyncio.CancelledError:
        current = asyncio.current_task()
        caller_cancelled = bool(
            current is not None
            and callable(getattr(current, "cancelling", None))
            and current.cancelling() > 0
        )
        if not caller_cancelled and task.cancelled():
            # Only the watched child task was cancelled by another owner; do not
            # misclassify that as cancellation of the outer cleanup coordinator.
            return False
        if owner is not None:
            retain_cleanup_task(task, owner)
        else:
            task.cancel()
            task.add_done_callback(_consume_task_result)
        raise
    except Exception:
        logger.warning("Failed while awaiting %s", label, exc_info=True)
        return False
    return True


def raise_collected_errors(message: str, errors: Sequence[BaseException]) -> None:
    """Raise a single failure directly or preserve multiple failures together."""
    if not errors:
        return
    if len(errors) == 1:
        raise errors[0]
    exceptions = [err for err in errors if isinstance(err, Exception)]
    if len(exceptions) == len(errors):
        raise ExceptionGroup(message, exceptions)
    raise BaseExceptionGroup(message, list(errors))
