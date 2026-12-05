"""Cancellation-aware preflight and hook boundaries for an agent turn."""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Any, Awaitable, TypeVar

from backend.async_cleanup import cancel_and_drain
from backend.agent.run_context import RunContext
from backend.hooks.manager import HookEvent

logger = logging.getLogger(__name__)
_PREFLIGHT_DRAIN_TIMEOUT_SECONDS = 2.5


class PhaseDeadlineExceeded(asyncio.TimeoutError):
    """The active turn phase exhausted its absolute deadline."""


PreflightResult = TypeVar("PreflightResult")


@dataclass(frozen=True, slots=True)
class TurnPreflightResult:
    user_message: str
    deadline_reached: bool
    blocked: bool
    block_message: str
    session_hook_result: Any | None
    prompt_hook_result: Any | None
    # SessionStart hooks may provide a synthetic first user message and paths
    # that should be watched for FileChanged.  Keep both values on the
    # preflight boundary instead of silently dropping them.
    initial_user_message: str = ""
    watch_paths: tuple[str, ...] = ()


async def prepare_turn_input(
    user_message: str,
    *,
    state: Any,
    turn_kernel: Any,
    session_id: str,
    deadline: float | None,
    cancel_event: asyncio.Event | None,
    hook_manager: Any | None,
    input_restored: bool = False,
    run_context: RunContext | None = None,
    llm: Any = None,
) -> TurnPreflightResult:
    """Run hooks and schedule the one canonical turn input."""
    deadline_reached = False
    blocked = False
    block_message = ""
    session_hook_result = None
    prompt_hook_result = None
    initial_user_message = ""
    watch_paths: tuple[str, ...] = ()

    try:
        if input_restored and run_context is not None and run_context.is_subagent and hook_manager:
            hook_manager._session_started = True
        if (
            not input_restored
            and run_context is not None and run_context.is_subagent
            and hook_manager and session_id
            and hook_manager.has_hooks(HookEvent.SUBAGENT_START)
        ):
            session_hook_result = await await_preflight(
                hook_manager.run_subagent_start_once(
                    subagent_id=session_id,
                    agent_type=str(state.prompt_context.get("subagent") or ""),
                ),
                deadline=deadline,
                cancel_event=cancel_event,
                run_context=run_context,
                llm=llm,
            )
        if (
            not deadline_reached
            and not input_restored
            and not (run_context is not None and run_context.is_subagent)
            and hook_manager
            and session_id
            and hook_manager.has_hooks(HookEvent.SESSION_START)
        ):
            session_hook_result = await await_preflight(
                hook_manager.run_session_start_once(session_id),
                deadline=deadline,
                cancel_event=cancel_event,
                run_context=run_context,
                llm=llm,
            )
            if session_hook_result.prevent_continuation:
                blocked = True
                block_message = session_hook_result.stop_reason or "SessionStart hook stopped execution"
            initial_user_message = str(
                getattr(session_hook_result, "initial_user_message", "") or ""
            ).strip()
            raw_watch_paths = getattr(session_hook_result, "watch_paths", ())
            if isinstance(raw_watch_paths, (list, tuple, set)):
                watch_paths = tuple(
                    dict.fromkeys(
                        str(path).strip()
                        for path in raw_watch_paths
                        if str(path or "").strip()
                    )
                )
            if initial_user_message:
                # Headless callers may provide an initial message separately
                # from the user turn. Consume it only when no user turn exists
                # and retain the hook value for embedding callers.
                if not str(user_message or "").strip():
                    user_message = initial_user_message
                    state.user_message = user_message
                elif isinstance(getattr(state, "prompt_context", None), dict):
                    state.prompt_context["hook_initial_user_message"] = initial_user_message
            if watch_paths and isinstance(getattr(state, "prompt_context", None), dict):
                state.prompt_context["hook_watch_paths"] = list(watch_paths)
        if (
            not deadline_reached
            and not blocked
            and not input_restored
            and hook_manager
            and hook_manager.has_hooks(HookEvent.USER_PROMPT_SUBMIT)
        ):
            prompt_hook_result = await await_preflight(
                hook_manager.run_user_prompt_submit(user_message),
                deadline=deadline,
                cancel_event=cancel_event,
                run_context=run_context,
                llm=llm,
            )
            if prompt_hook_result.blocked:
                blocked = True
                block_message = (
                    prompt_hook_result.message
                    or prompt_hook_result.feedback
                    or "User prompt blocked by hook"
                )
            elif prompt_hook_result.has_updated_input:
                user_message = prompt_hook_result.updated_input
                state.user_message = user_message
    except PhaseDeadlineExceeded:
        deadline_reached = True
        logger.warning("Turn deadline reached while running prompt hooks")

    if not blocked and not input_restored:
        turn_kernel.schedule_user_input(user_message)
    return TurnPreflightResult(
        user_message=user_message,
        deadline_reached=deadline_reached,
        blocked=blocked,
        block_message=block_message,
        session_hook_result=session_hook_result,
        prompt_hook_result=prompt_hook_result,
        initial_user_message=initial_user_message,
        watch_paths=watch_paths,
    )


async def await_preflight(
    operation: Awaitable[PreflightResult],
    *,
    deadline: float | None,
    cancel_event: asyncio.Event | None,
    run_context: RunContext | None = None,
    llm: Any = None,
) -> PreflightResult:
    """Wait for preflight work under the turn's cancellation/deadline fence."""
    task = asyncio.ensure_future(operation)
    owner = run_context if run_context is not None else RunContext()
    cancel_task = asyncio.create_task(cancel_event.wait()) if cancel_event is not None else None
    waiters = {task, *([cancel_task] if cancel_task is not None else [])}
    timeout = max(0.0, deadline - time.monotonic()) if deadline is not None else None
    try:
        # Own the awaitable, but stop it before its first step when the phase
        # has already ended. Even a synchronous hook prefix can mutate files.
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError
        if timeout == 0.0:
            raise PhaseDeadlineExceeded
        done, _ = await asyncio.wait(waiters, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
        if cancel_task is not None and cancel_task in done:
            raise asyncio.CancelledError
        if task in done:
            return task.result()
        raise PhaseDeadlineExceeded
    except (asyncio.CancelledError, PhaseDeadlineExceeded):
        await owner.drain_lifecycle_task(
            task, timeout=_PREFLIGHT_DRAIN_TIMEOUT_SECONDS,
            label="agent preflight operation", llm=llm,
        )
        raise
    finally:
        if cancel_task is not None:
            await cancel_and_drain(
                [cancel_task], timeout=0.1, label="agent preflight cancellation waiter"
            )


async def run_stop_failure_hook(
    error: str,
    *,
    error_details: str = "",
    last_assistant_message: str = "",
    hook_manager: Any | None,
) -> None:
    if not hook_manager or not hook_manager.has_hooks(HookEvent.STOP_FAILURE):
        return
    try:
        await hook_manager.run_stop_failure(
            error,
            error_details=error_details,
            last_assistant_message=last_assistant_message,
        )
    except Exception as exc:
        logger.warning("stop_failure hook failed: %s", exc)
