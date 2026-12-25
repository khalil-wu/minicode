from __future__ import annotations

import asyncio
import json
import logging
import time
from datetime import datetime, timezone
from typing import Any, Protocol, runtime_checkable

import anyio

from backend.feature_flags import load_feature_flags
from backend.tools.base import BaseTool, FatalToolError, PermissionLevel, ToolResult, ToolSchema
from backend.tools.contracts import ToolSpec

logger = logging.getLogger(__name__)

CURRENT_TIME_UNAVAILABLE_MESSAGE = "failed to read current time"


@runtime_checkable
class TimeProvider(Protocol):
    """Codex TimeProvider abstraction for deterministic / client-supplied clocks."""

    async def current_time(self, thread_id: str) -> datetime: ...

    async def sleep(self, thread_id: str, duration_seconds: float) -> None: ...


class SystemTimeProvider:
    """Default local-wall-clock TimeProvider."""

    async def current_time(self, thread_id: str) -> datetime:
        del thread_id
        return datetime.now(timezone.utc)

    async def sleep(self, thread_id: str, duration_seconds: float) -> None:
        del thread_id
        await asyncio.sleep(duration_seconds)


def format_current_time_reminder(current_time: datetime) -> tuple[str, str]:
    """Return `(formatted_utc, reminder_body)` matching Codex `CurrentTimeReminder`."""
    utc_dt = (
        current_time.replace(tzinfo=timezone.utc)
        if current_time.tzinfo is None
        else current_time.astimezone(timezone.utc)
    )
    formatted = utc_dt.strftime("%Y-%m-%d %H:%M:%S UTC")
    return formatted, f"It is {formatted}."


def _resolve_clock_context(context: Any) -> tuple[Any | None, str, bool, str]:
    owner = getattr(context, "run_context", None) if context is not None else None
    provider = getattr(owner, "time_provider", None) if owner is not None else None
    if provider is None and context is not None:
        provider = getattr(context, "time_provider", None)
    clock_source = str(getattr(owner, "clock_source", "") or "system").strip().lower()
    if owner is not None and getattr(owner, "nonfatal_clock_read_errors", None) is not None:
        nonfatal = bool(getattr(owner, "nonfatal_clock_read_errors"))
    else:
        nonfatal = bool(load_feature_flags().enabled("nonfatal_clock_read_errors", False))
    thread_id = ""
    if context is not None:
        thread_id = str(
            getattr(context, "conversation_id", "")
            or getattr(context, "session_id", "")
            or ""
        ).strip()
    return provider, clock_source, nonfatal, thread_id


class SleepTool(BaseTool):
    name = "clock__sleep"
    should_defer = False
    description = "Pause execution for a specified duration. The sleep ends early when new input arrives for the active turn. Returns the elapsed wall-clock time."
    permission = PermissionLevel.AUTO
    read_only = True
    timeout_seconds = None
    result_kind = "status"
    display_label = "Sleep"
    max_result_chars = None
    # The handler emits the dedicated Sleep item after parsing succeeds.
    projection_visibility = "debug"
    projection_failure_visibility = "debug"

    def get_spec(self):
        return ToolSpec(
            name=self.name,
            capability="time.sleep",
            toolset="core",
            exposure="direct_model_only",
            namespace="clock",
            required_args=("duration_ms",),
        )

    def get_schema(self):
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "duration_ms": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 43_200_000,
                        "description": "How long to sleep in milliseconds. Must be between 1 and 43200000.",
                    }
                },
                "required": ["duration_ms"],
                "additionalProperties": False,
            },
            namespace="clock",
            namespace_description="Tools for reading and waiting on time.",
            namespace_tool_name="sleep",
        )

    def model_schema(self) -> ToolSchema:
        # core/src/tools/handlers/sleep.rs::create_sleep_tool advertises a
        # number. Keep the integer and bounds checks in the execution schema.
        schema = self.get_schema()
        properties = schema.parameters["properties"]
        properties["duration_ms"] = {"type": "number", "description": properties["duration_ms"]["description"]}
        return schema

    async def execute(self, args, context=None):
        duration = args["duration_ms"]
        if isinstance(duration, bool) or not isinstance(duration, int) or not 1 <= duration <= 43_200_000:
            return self._error_result("duration_ms must be an integer between 1 and 43200000")
        started = time.monotonic()
        owner = context.run_context if context is not None else None
        queue = owner.turn_input_queue if owner is not None else None
        provider, clock_source, nonfatal, thread_id = _resolve_clock_context(context)
        if clock_source == "external" and (
            provider is None or not callable(getattr(provider, "sleep", None))
        ):
            if nonfatal:
                logger.error(
                    "external clock source requested for sleep but no time provider is bound (thread_id=%s)",
                    thread_id,
                )
                return ToolResult(
                    content=CURRENT_TIME_UNAVAILABLE_MESSAGE,
                    is_error=True,
                    result_kind="status",
                    runtime_metadata={
                        "current_time_unavailable": True,
                        "content_kind": "current_time.unavailable",
                    },
                )
            raise FatalToolError("failed to read current time: external clock source requested but no time provider is bound")

        cancel_event = getattr(context, "cancel_event", None) if context is not None else None
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError("Sleep cancelled")

        sleep_item = {
            "type": "sleep",
            "id": str(getattr(context, "tool_call_id", "") or ""),
            "duration_ms": duration,
        }
        emit_event = getattr(context, "emit_event", None) if context is not None else None
        if callable(emit_event):
            await emit_event("item.started", {"item": dict(sleep_item)})

        use_provider_sleep = (
            provider is not None
            and callable(getattr(provider, "sleep", None))
            and (clock_source == "external" or not isinstance(provider, SystemTimeProvider))
        )
        duration_seconds = duration / 1000.0
        waiters: list[asyncio.Task[Any]] = []
        activity_task: asyncio.Task[Any] | None = None
        cancel_task: asyncio.Task[Any] | None = None
        sleep_task: asyncio.Task[Any] | None = None
        interrupted = False
        cancelled = False
        has_pending_input = queue is not None and bool(queue.pending_count())

        if queue is not None and not has_pending_input:
            activity_timeout = max(duration_seconds, 86_400.0) if use_provider_sleep else duration_seconds
            activity_task = asyncio.create_task(
                queue.wait_for_activity(after_seq=queue.activity_cursor(), timeout=activity_timeout)
            )
            waiters.append(activity_task)
        if cancel_event is not None:
            cancel_task = asyncio.create_task(cancel_event.wait())
            waiters.append(cancel_task)
        if use_provider_sleep and not has_pending_input:
            sleep_task = asyncio.create_task(provider.sleep(thread_id, duration_seconds))
            waiters.append(sleep_task)

        try:
            if has_pending_input:
                interrupted = True
            elif sleep_task is not None:
                while True:
                    active_waiters = [w for w in waiters if not w.done()]
                    if not active_waiters:
                        break
                    done, _ = await asyncio.wait(active_waiters, return_when=asyncio.FIRST_COMPLETED)
                    if (cancel_task is not None and cancel_task in done) or (
                        cancel_event is not None and cancel_event.is_set()
                    ):
                        raise asyncio.CancelledError("Sleep cancelled")
                    if sleep_task in done:
                        try:
                            sleep_task.result()
                        except asyncio.CancelledError:
                            raise
                        except Exception as exc:
                            if nonfatal:
                                logger.error("failed to sleep via external time provider for thread %s: %s", thread_id, exc)
                                return ToolResult(
                                    content=CURRENT_TIME_UNAVAILABLE_MESSAGE,
                                    is_error=True,
                                    result_kind="status",
                                    runtime_metadata={"current_time_unavailable": True, "content_kind": "current_time.unavailable"},
                                )
                            raise FatalToolError(f"failed to read current time: {exc}") from exc
                        interrupted = False
                        break
                    if activity_task is not None and activity_task in done:
                        if bool(activity_task.result()):
                            interrupted = True
                            break
                        # Timed out waiting for activity while external provider sleep is still running.
                        activity_task = asyncio.create_task(
                            queue.wait_for_activity(after_seq=queue.activity_cursor(), timeout=86_400.0)
                        )
                        waiters.append(activity_task)
            elif waiters:
                done, _ = await asyncio.wait(waiters, timeout=duration_seconds, return_when=asyncio.FIRST_COMPLETED)
                if (cancel_task is not None and cancel_task in done) or (
                    cancel_event is not None and cancel_event.is_set()
                ):
                    raise asyncio.CancelledError("Sleep cancelled")
                if activity_task is not None and activity_task in done:
                    interrupted = bool(activity_task.result())
            else:
                await asyncio.sleep(duration_seconds)
        except asyncio.CancelledError:
            # handlers/sleep.rs:105–143 only completes a sleep that returned
            # from its timer or input wait. User Stop drops the handler.
            cancelled = True
            raise
        finally:
            for waiter in waiters:
                if not waiter.done():
                    waiter.cancel()
            await asyncio.gather(*waiters, return_exceptions=True)
            if not cancelled and callable(emit_event):
                with anyio.CancelScope(shield=True):
                    await emit_event("item.completed", {"item": dict(sleep_item)})

        elapsed = time.monotonic() - started
        message = "Sleep interrupted by new input." if interrupted else "Sleep completed."
        return ToolResult(
            content=f"Wall time: {elapsed:.4f} seconds\n{message}",
            result_kind="status",
            duration_ms=int(elapsed * 1000),
            runtime_metadata={
                "elapsed_seconds": elapsed,
                "interrupted": interrupted,
                "sleep_item": sleep_item,
            },
        )


class CurrentTimeTool(BaseTool):
    name = "clock__curr_time"
    should_defer = False
    description = "Return the current time in UTC."
    permission = PermissionLevel.AUTO
    read_only = True
    result_kind = "status"
    output_schema = {
        "type": "object",
        "properties": {
            "current_time": {
                "type": "string",
                "description": "Current UTC time formatted as YYYY-MM-DD HH:MM:SS UTC.",
            }
        },
        "required": ["current_time"],
        "additionalProperties": False,
    }

    def get_spec(self):
        return ToolSpec(
            name=self.name,
            capability="time.read",
            toolset="core",
            exposure="core",
            namespace="clock",
        )

    def get_schema(self):
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={"type": "object", "properties": {}, "additionalProperties": False},
            namespace="clock",
            namespace_description="Tools for reading and waiting on time.",
            namespace_tool_name="curr_time",
            output_schema=self.output_schema,
        )

    async def execute(self, args, context=None):
        del args
        provider, clock_source, nonfatal, thread_id = _resolve_clock_context(context)
        try:
            if provider is not None and callable(getattr(provider, "current_time", None)):
                raw_time = await provider.current_time(thread_id)
                if isinstance(raw_time, (int, float)) and not isinstance(raw_time, bool):
                    now = datetime.fromtimestamp(float(raw_time), tz=timezone.utc)
                elif isinstance(raw_time, datetime):
                    now = raw_time
                else:
                    raise ValueError(f"Unsupported current_time value from provider: {type(raw_time).__name__}")
            elif clock_source == "external":
                raise RuntimeError("external clock source requested but no time provider is bound")
            else:
                now = datetime.now(timezone.utc)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if nonfatal:
                logger.error(
                    "failed to read current time for the clock tool (thread_id=%s): %s",
                    thread_id,
                    exc,
                )
                return ToolResult(
                    content=CURRENT_TIME_UNAVAILABLE_MESSAGE,
                    is_error=True,
                    result_kind="status",
                    runtime_metadata={
                        "current_time_unavailable": True,
                        "content_kind": "current_time.unavailable",
                    },
                )
            raise FatalToolError(f"failed to read current time: {exc}") from exc

        formatted, reminder_body = format_current_time_reminder(now)
        payload = {"current_time": formatted}
        return ToolResult(
            content=reminder_body,
            result_kind="status",
            runtime_metadata={
                "code_mode_result": payload,
                "content_kind": "current_time.reminder",
            },
        )
