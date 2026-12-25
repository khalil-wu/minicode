"""Ordered tool-batch execution after a provider response settles."""

from __future__ import annotations

import asyncio
from copy import deepcopy
from contextlib import ExitStack, aclosing
from dataclasses import dataclass, replace
import inspect
import logging
import os
import time
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

from backend.agent.context import ContextBuilder
from backend.agent.loop_preflight import await_preflight
from backend.agent.control_tools import CONTROL_TOOL_NAMES, ControlToolRouter
from backend.agent.final_tool_request import (
    FinalExecutableToolRequest,
    canonical_tool_request_digest,
)
from backend.agent.message import AgentEvent
from backend.agent.state import AgentState
from backend.agent.tool_events import (
    tool_call_start_event,
    tool_start_times as _tool_start_times,
)
from backend.agent.tool_execution import (
    _apply_pre_tool_hook,
    _authorize_final_tool_request,
    _bind_final_tool_request,
    _bound_final_tool_request,
    _detached_tool_diff,
    _display_path_for_tool_arg,
    _emit_tool_first_output_span,
    _emit_tool_runtime_span,
    _execution_exception_result,
    _final_tool_request_digest,
    _invalidate_workspace_views_after_mutation,
    _permission_decision_denial,
    _record_hook_additional_contexts,
    _tool_for_call,
    _tool_hook_cwd,
    _tool_hook_manager,
    _tool_hook_request,
    _tool_output_was_streamed,
    _tool_streams_output,
    _tool_supports_diff,
    _tool_turn_id,
    _watch_cleanup_receipt_settlement,
    invalid_tool_call_guard_reason,
    missing_required_tool_argument_reason,
    normalize_tool_call_event,
    prepare_tool_call_sequence,
    preextract_node_repl_evidence,
    run_tool_with_timeout,
    tool_dispatch_scope,
    store_result_events,
    subagent_scope_guard_reason,
    tool_result_diff,
    tool_call_event_payload,
    toolset_policy_guard_reason,
)
from backend.agent.tool_execution_guardrails import (
    invalid_call_result as _invalid_call_result,
    rejection_result as _rejection_result,
)
from backend.agent.tool_projection import result_kind_for_tool
from backend.agent.tool_runtime import (
    tool_is_idempotent as _tool_is_idempotent,
    tool_side_effect_kind as _tool_side_effect_kind,
)
from backend.async_cleanup import (
    CANCELLATION_DRAIN_TIMEOUT_SECONDS,
    cancel_and_drain,
    cancel_and_drain_receipt,
)
from backend.atomic_io import await_task_despite_cancellation
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import (
    PermissionContext,
    PermissionDecision,
    ToolExecutionContext,
)
from backend.tools.base import PermissionLevel, ToolResult
from backend.tools.registry import ToolRegistry

logger = logging.getLogger(__name__)

_CREATED_FILE_EDIT_TRACKER_KEY = "_created_file_edit_records"


SHELL_COMMAND_TOOL_NAMES = frozenset({"run_command", "exec_command"})


def _shell_command_text(arguments: dict[str, Any] | None) -> Any:
    args = arguments or {}
    if "command" in args:
        return args["command"]
    if "cmd" in args:
        return args["cmd"]
    return ""


@dataclass(frozen=True)
class _ToolBatchRuntime:
    ctx: ContextBuilder
    state: AgentState
    tool_registry: ToolRegistry
    tool_ctx: ToolExecutionContext
    iteration_id: str
    turn_id: str = ""
    permission_checker: PermissionChecker | None = None
    permission_context: PermissionContext | None = None
    approval_handler: Callable | None = None


def _parallel_tool_concurrency(batch_size: int) -> int:
    raw = os.environ.get("MINICODE_MAX_TOOL_CONCURRENCY", "").strip()
    # The tool's concurrency contract and ordered read/write gate own
    # admission. Only an explicit host setting adds a numerical ceiling.
    return min(batch_size, max(1, int(raw))) if raw else max(1, batch_size)


def _parallel_tool_batch_timeout() -> float | None:
    raw = os.environ.get("MINICODE_TOOL_BATCH_TIMEOUT_SECONDS", "").strip()
    if not raw:
        return None
    try:
        timeout = float(raw)
    except ValueError:
        return None
    return timeout if timeout > 0 else None


def _context_before_dispatch(tc, context, tool_registry, context_builder):
    from backend.agent.tool_environments import execution_context_for_call
    from backend.skills.implicit import admit_implicit_skill_invocation

    context = execution_context_for_call(tc, context, _tool_for_call(tc, tool_registry))
    admit_implicit_skill_invocation(tool_name=tc.name, args=tc.arguments,
        tool_context=context, context_builder=context_builder)
    return context


def tool_output_delta_events(
    tc: ToolCallEvent,
    result: ToolResult,
    *,
    tool_registry: ToolRegistry,
    turn_id: str = "",
    iteration_id: str = "",
) -> list[AgentEvent]:
    if (
        result.is_error
        or not _tool_streams_output(tc.name, tool_registry)
        or not result.content
    ):
        return []

    return [
        AgentEvent.tool_output_delta(
            id=tc.id,
            output=result.content,
            stream="stdout",
            turn_id=turn_id,
            iteration_id=iteration_id,
            step_id=tc.id,
        )
    ]


async def _emit_tool_completed_runtime_span(
    tc: ToolCallEvent,
    tool_ctx: ToolExecutionContext,
    result_event: AgentEvent,
    *,
    iteration_id: str = "",
) -> None:
    payload = result_event.data if isinstance(result_event.data, dict) else {}
    final_status = str(payload.get("status") or "").strip().lower()
    failed = final_status in {"failed", "blocked", "timeout"} or bool(
        payload.get("is_error")
    )
    duration_value = payload.get("duration_ms")
    duration_ms = int(duration_value) if isinstance(duration_value, int) else None
    summary = str(
        payload.get("display_summary")
        or payload.get("user_summary")
        or payload.get("summary")
        or ("Failed " + tc.name if failed else "Completed " + tc.name)
    )
    await _emit_tool_runtime_span(
        tc,
        tool_ctx,
        event="tool.completed",
        iteration_id=iteration_id,
        phase="tool",
        status="failed" if failed else "completed",
        summary=summary,
        detail=str(payload.get("limitation") or ""),
        duration_ms=duration_ms,
        data={
            "tool_status": final_status,
            "result_kind": payload.get("result_kind") or "",
            "projection": payload.get("projection") or "",
        },
    )


def batch_tool_calls(
    tool_calls: list[ToolCallEvent],
    tool_registry: ToolRegistry,
) -> list[tuple[bool, list[ToolCallEvent]]]:
    """Group tool calls for parallel execution, preserving model order.

    Only *consecutive* concurrency-safe tools are batched together. A mutating
    tool that sits between two reads is
    NOT reordered past them: `read A → edit B → read C` stays in that order, so
    a read that depends on an earlier edit's result cannot run before it. Each
    maximal run of adjacent safe tools becomes one parallel batch; every other
    call starts its own batch.
    """
    if not tool_calls:
        return []
    batches: list[tuple[bool, list[ToolCallEvent]]] = []
    for tc in tool_calls:
        tool = _tool_for_call(tc, tool_registry)
        try:
            # A third-party/MCP classifier is metadata, not turn control.
            # Claude Code falls back to serial execution when it throws; do
            # the same so a bad extension cannot abort the entire model turn.
            is_safe = bool(tool and tool.is_concurrency_safe(tc.arguments))
        except Exception:
            logger.warning(
                "Tool concurrency classification failed; executing serially: %s",
                tc.name,
                exc_info=True,
            )
            is_safe = False
        if is_safe and batches and batches[-1][0]:
            batches[-1][1].append(tc)
        else:
            batches.append((is_safe, [tc]))
    return batches


def _store_final_tool_result(
    tc: ToolCallEvent,
    result: ToolResult,
    *,
    ctx: ContextBuilder,
    state: AgentState,
    tool_ctx: ToolExecutionContext,
    iteration_id: str,
    turn_id: str,
    status: str | None = None,
    diff: dict[str, Any] | None = None,
    tool_registry: ToolRegistry,
    append_context_result: Callable[..., None] | None = None,
    preextracted_node_repl_items: list[Any] | None = None,
) -> tuple[list[AgentEvent], list[dict[str, str]]]:
    """Commit the completed observation before any transport await or yield."""
    if tool_ctx.environment_bindings is not None:
        tool_ctx = tool_ctx.environment_bindings.admitted_context(tc, tool_ctx)
    notices: list[AgentEvent] = []
    request_digest = _final_tool_request_digest(tc) or canonical_tool_request_digest(
        tc.name,
        tc.arguments or {},
    )
    if result.request_digest != request_digest:
        result = replace(result, request_digest=request_digest)
    diff = tool_result_diff(result, diff, status=status)
    if tc.name in {"read_file", "run_command", "exec_command"} and not result.is_error and tool_ctx.run_context is not None:
        skill_manager = tool_ctx.run_context.skill_manager
        if skill_manager is not None:
            from backend.agent.skill_activation import implicit_skill_for_tool

            skill = implicit_skill_for_tool(skill_manager, tc.name, tc.arguments, tool_ctx.workspace_root)
            if skill is not None and skill.name not in state.active_skills:
                state.active_skills.append(skill.name)
                mcp_manager = tool_ctx.run_context.mcp_manager
                missing = [
                    server for server in skill.mcp_dependencies
                    if mcp_manager is None or mcp_manager.get_client(server) is None
                ]
                if missing:
                    names = ", ".join(missing)
                    result = replace(result, content=result.content + (
                        f"\n\nMCP dependency unavailable for Skill '{skill.name}': {names}. "
                        "Do not assume those tools or resources are available."
                    ))
                    notices.append(AgentEvent(
                        type="system_notice",
                        data={"content": f"Skill '{skill.name}' requires MCP server(s) that are not connected: {names}."},
                    ))
    if not result.is_error or "committed_diff" in result.runtime_metadata:
        _track_created_file_edits(tc, diff, tool_ctx)
    removed_records = _reconcile_removed_created_file_edits(tool_ctx, result.removed_file_paths)
    if removed_records:
        superseded_ids = list(
            dict.fromkeys(
                [
                    *result.superseded_tool_call_ids,
                    *(str(item.get("tool_call_id") or "") for item in removed_records),
                ]
            )
        )
        superseded_ids = [value for value in superseded_ids if value]
        removed_paths = list(
            dict.fromkeys(
                [
                    *result.removed_file_paths,
                    *(
                        str(item.get("display_path") or item.get("resolved_path") or "")
                        for item in removed_records
                    ),
                ]
            )
        )
        removed_paths = [value for value in removed_paths if value]
        result = replace(
            result,
            superseded_tool_call_ids=superseded_ids,
            removed_file_paths=removed_paths,
        )
    events = store_result_events(
        tc,
        result,
        ctx,
        state,
        status=status,
        diff=diff,
        iteration_id=iteration_id,
        turn_id=turn_id,
        tool_ctx=tool_ctx,
        tool_registry=tool_registry,
        append_context_result=append_context_result,
        preextracted_node_repl_items=preextracted_node_repl_items,
    )
    return [*notices, *events], removed_records


async def _emit_final_tool_result(
    tc: ToolCallEvent,
    result: ToolResult,
    events: list[AgentEvent],
    removed_records: list[dict[str, str]],
    *,
    tool_ctx: ToolExecutionContext,
    tool_registry: ToolRegistry,
    iteration_id: str,
    turn_id: str,
    buffered_output: bool = False,
    prefix_events: list[AgentEvent] | None = None,
) -> AsyncIterator[AgentEvent]:
    if buffered_output and not _tool_output_was_streamed(tool_ctx, tc.id):
        if _tool_streams_output(tc.name, tool_registry) and result.content and not result.is_error:
            await _emit_tool_first_output_span(tc, tool_ctx, iteration_id=iteration_id,
                detail="Buffered command output available")
        for event in tool_output_delta_events(tc, result, tool_registry=tool_registry,
                turn_id=turn_id, iteration_id=iteration_id):
            yield event
    for event in prefix_events or []:
        event.data = tool_call_event_payload(tc, tool_ctx, event.data)
        yield event
    emit = tool_ctx.emit_event
    if emit is not None:
        for item in removed_records:
            try:
                payload = {"path": item["display_path"] or item["resolved_path"], "event": "deleted",
                    "temporary": True, "supersedes_tool_call_id": item["tool_call_id"]}
                if tool_ctx.workspace_root is not None:
                    payload["workspace_root"] = str(tool_ctx.workspace_root)
                await emit("file.changed", tool_call_event_payload(tc, tool_ctx, payload))
            except Exception as exc:
                logger.debug("temporary file removal emit failed: %s", exc)
    if events:
        await _emit_tool_completed_runtime_span(
            tc,
            tool_ctx,
            events[-1],
            iteration_id=iteration_id,
        )
    for event in events:
        event.data = tool_call_event_payload(tc, tool_ctx, event.data)
        yield event


async def _finalize_tool_result(
    tc: ToolCallEvent,
    result: ToolResult,
    *,
    ctx: ContextBuilder,
    state: AgentState,
    tool_ctx: ToolExecutionContext,
    iteration_id: str,
    turn_id: str,
    status: str | None = None,
    diff: dict[str, Any] | None = None,
    tool_registry: ToolRegistry,
    append_context_result: Callable[..., None] | None = None,
    buffered_output: bool = False,
    prefix_events: list[AgentEvent] | None = None,
) -> AsyncIterator[AgentEvent]:
    preextracted_node_repl_items = await preextract_node_repl_evidence(tc, result, tool_ctx)
    events, removed = _store_final_tool_result(tc, result, ctx=ctx, state=state,
        tool_ctx=tool_ctx, iteration_id=iteration_id, turn_id=turn_id, status=status,
        diff=diff, tool_registry=tool_registry, append_context_result=append_context_result,
        preextracted_node_repl_items=preextracted_node_repl_items)
    async for event in _emit_final_tool_result(tc, result, events, removed,
            tool_ctx=tool_ctx, tool_registry=tool_registry, iteration_id=iteration_id,
            turn_id=turn_id, buffered_output=buffered_output, prefix_events=prefix_events):
        yield event


def _captured_command_cwd(request: Any) -> Path | None:
    """The frozen shell cwd of a captured command request; None for non-shell or remote requests."""
    native = getattr(request, "exec_policy", None)
    cwd = getattr(getattr(native, "command", None), "cwd", None)
    return cwd if isinstance(cwd, Path) else None


async def _reject_tool_call(
    tc: ToolCallEvent,
    auto_queue: list[ToolCallEvent],
    result: ToolResult,
    *,
    runtime: _ToolBatchRuntime,
    started_epoch: float | None = None,
    status: str = "blocked",
) -> AsyncIterator[AgentEvent]:
    """Flush pending auto-queue, emit a blocked tool-call event, and store the result."""
    async with aclosing(_flush_queue(
        auto_queue,
        ctx=runtime.ctx,
        state=runtime.state,
        tool_registry=runtime.tool_registry,
        tool_ctx=runtime.tool_ctx,
        iteration_id=runtime.iteration_id,
        permission_checker=runtime.permission_checker,
        permission_context=runtime.permission_context,
        approval_handler=runtime.approval_handler,
    )) as child_events:
        async for ev in child_events:
            yield ev
    auto_queue.clear()
    epoch = started_epoch if started_epoch is not None else time.time()
    yield tool_call_start_event(
        tc,
        started_epoch=epoch,
        iteration_id=runtime.iteration_id,
        tool_registry=runtime.tool_registry,
        turn_id=runtime.turn_id,
        workspace_root=runtime.tool_ctx.workspace_root,
    )
    async for event in _finalize_tool_result(
        tc,
        result,
        ctx=runtime.ctx,
        state=runtime.state,
        status=status,
        diff=None,
        iteration_id=runtime.iteration_id,
        turn_id=runtime.turn_id,
        tool_ctx=runtime.tool_ctx,
        tool_registry=runtime.tool_registry,
    ):
        yield event


def _track_created_file_edits(
    tc: ToolCallEvent,
    diff: dict[str, Any] | None,
    tool_ctx: ToolExecutionContext,
) -> None:
    if not isinstance(diff, dict):
        return
    files = diff.get("files")
    if not isinstance(files, list):
        return
    tracker = tool_ctx.metadata.setdefault(_CREATED_FILE_EDIT_TRACKER_KEY, {})
    if not isinstance(tracker, dict):
        tracker = {}
        tool_ctx.metadata[_CREATED_FILE_EDIT_TRACKER_KEY] = tracker
    for item in files:
        if not isinstance(item, dict) or str(item.get("status") or "").lower() not in {
            "added",
            "created",
            "new",
        }:
            continue
        raw_path = str(item.get("path_uri") or item.get("path") or "").strip()
        if not raw_path:
            continue
        resolved, display_path = _display_path_for_tool_arg(raw_path, tool_ctx)
        key = ((str(id(tool_ctx.turn_environment.environment)), resolved.uri)
            if tool_ctx.turn_environment is not None else os.path.normcase(str(resolved)))
        tracker[key] = {
            "tool_call_id": tc.id,
            "resolved_path": str(resolved),
            "display_path": display_path,
            "environment_id": tool_ctx.environment_id,
        }


def _reconcile_removed_created_file_edits(
    tool_ctx: ToolExecutionContext,
    removed_paths=(),
) -> list[dict[str, str]]:
    tracker = tool_ctx.metadata.get(_CREATED_FILE_EDIT_TRACKER_KEY)
    if not isinstance(tracker, dict) or not tracker:
        return []
    if tool_ctx.turn_environment is not None:
        scope = tool_ctx.permission.environment_scope
        paths = {scope.resolve_path(path).uri for path in removed_paths}
        removed = []
        for key, record in tuple(tracker.items()):
            if record.get("environment_id") == tool_ctx.environment_id and record["resolved_path"] in paths:
                removed.append(record)
                tracker.pop(key)
        return removed
    removed: list[dict[str, str]] = []
    for key, raw_record in list(tracker.items()):
        if isinstance(key, tuple):
            continue  # Executor records are reconciled only from their actual URI results.
        if not isinstance(raw_record, dict):
            tracker.pop(key, None)
            continue
        resolved_path = str(raw_record.get("resolved_path") or "").strip()
        if not resolved_path or Path(resolved_path).exists():
            continue
        removed.append(
            {
                "tool_call_id": str(raw_record.get("tool_call_id") or ""),
                "resolved_path": resolved_path,
                "display_path": str(raw_record.get("display_path") or resolved_path),
            }
        )
        tracker.pop(key, None)
    return removed


def _parallel_fallback_result(
    tc: ToolCallEvent,
    *,
    status: str,
    content: str,
    tool_registry: ToolRegistry,
    tool_ctx: ToolExecutionContext,
    reason: str,
    requested: bool,
) -> ToolResult:
    """Build a call-specific fallback without losing cleanup evidence."""
    receipt = tool_ctx.cleanup_receipts.get(tc.id)
    if not isinstance(receipt, dict):
        receipt = {}
    if not receipt:
        receipt = {
            "resource_kind": "tool",
            "resource_id": tc.id,
            "reason": reason,
            "requested": bool(requested),
            "acknowledged": not requested,
            "completed": not requested,
            "timed_out": False,
            "pending": 0,
            "side_effect_kind": _tool_side_effect_kind(
                tc.name, tool_registry, tc.arguments, tool=_tool_for_call(tc, tool_registry)
            ),
            "request_digest": _final_tool_request_digest(tc)
            or canonical_tool_request_digest(tc.name, tc.arguments or {}),
            "retry_safe": not requested
            and _tool_is_idempotent(tc.name, tool_registry, tc.arguments, tool=_tool_for_call(tc, tool_registry)),
            "manual_recovery_required": bool(requested),
        }
        tool_ctx.cleanup_receipts[tc.id] = receipt
    return ToolResult(
        content=content,
        is_error=True,
        status=status,
        limitation=status,
        request_digest=str(receipt.get("request_digest") or ""),
        cleanup_receipt=receipt,
    )


def _bind_parallel_cleanup_receipt(
    tc: ToolCallEvent,
    *,
    tool_registry: ToolRegistry,
    tool_ctx: ToolExecutionContext,
    reason: str,
    requested: bool,
    task: asyncio.Task[Any],
    aggregate: Any,
) -> None:
    """Project aggregate batch cleanup into one concrete call's receipt."""
    existing = tool_ctx.cleanup_receipts.get(tc.id)
    if isinstance(existing, dict) and existing:
        existing.setdefault("batch_reason", reason)
        return
    cleanup_task = tool_ctx.cleanup_tasks_by_call.get(tc.id)
    receipt = aggregate.to_evidence(
        resource_kind="tool",
        resource_id=tc.id,
        reason=reason,
    )
    pending = cleanup_task is not None and not cleanup_task.done()
    receipt["pending"] = 1 if pending else 0
    receipt["completed"] = not pending
    receipt["timed_out"] = pending
    receipt["acknowledged"] = not pending
    receipt.update(
        {
            "requested": bool(requested),
            "side_effect_kind": _tool_side_effect_kind(
                tc.name, tool_registry, tc.arguments, tool=_tool_for_call(tc, tool_registry)
            ),
            "request_digest": _final_tool_request_digest(tc)
            or canonical_tool_request_digest(tc.name, tc.arguments or {}),
            "retry_safe": bool(task.done())
            and _tool_is_idempotent(tc.name, tool_registry, tc.arguments, tool=_tool_for_call(tc, tool_registry)),
            "manual_recovery_required": bool(
                (not task.done())
                or not _tool_is_idempotent(tc.name, tool_registry, tc.arguments, tool=_tool_for_call(tc, tool_registry))
            ),
        }
    )
    tool_ctx.cleanup_receipts[tc.id] = receipt
    if cleanup_task is not None and receipt.get("pending"):
        _watch_cleanup_receipt_settlement(cleanup_task, tool_ctx, tc.id)


async def execute_tool_batch(
    tool_calls: list[ToolCallEvent],
    *,
    ctx: ContextBuilder,
    state: AgentState,
    tool_registry: ToolRegistry,
    permission_checker: PermissionChecker,
    approval_handler: Callable | None,
    skill_manager: Any | None,
    permission_context: PermissionContext | None,
    tool_ctx: ToolExecutionContext,
    prepared_tool_calls: list[ToolCallEvent] | None = None,
    execution_limit: int | None = None,
    execution_limit_reason: str = "",
) -> AsyncIterator[AgentEvent]:
    from backend.agent.tool_environments import ToolEnvironmentBindings

    snapshot = tool_ctx.run_context.turn_environments if tool_ctx.run_context is not None else None
    bindings = ToolEnvironmentBindings(snapshot)
    bound_context = replace(tool_ctx, environment_bindings=bindings)
    try:
        with ExitStack() as dispatches:
            async with aclosing(_execute_tool_batch(tool_calls, dispatches=dispatches, ctx=ctx, state=state,
                    tool_registry=tool_registry, permission_checker=permission_checker,
                    approval_handler=approval_handler, skill_manager=skill_manager,
                    permission_context=permission_context, tool_ctx=bound_context,
                    prepared_tool_calls=prepared_tool_calls, execution_limit=execution_limit,
                    execution_limit_reason=execution_limit_reason)) as stream:
                async for event in stream:
                    yield event
    finally:
        await bindings.close_after_tools(bound_context)


async def _execute_tool_batch(
    tool_calls: list[ToolCallEvent], *, dispatches: ExitStack, ctx: ContextBuilder, state: AgentState,
    tool_registry: ToolRegistry, permission_checker: PermissionChecker,
    approval_handler: Callable | None, skill_manager: Any | None,
    permission_context: PermissionContext | None, tool_ctx: ToolExecutionContext,
    prepared_tool_calls: list[ToolCallEvent] | None = None,
    execution_limit: int | None = None, execution_limit_reason: str = "",
) -> AsyncIterator[AgentEvent]:
    from backend.mcp.registry import MCPToolProxy

    tool_ctx.tool_registry = tool_registry
    auto_queue: list[ToolCallEvent] = []
    iteration_id = tool_ctx.iteration_id or f"iter:{max(1, state.iterations)}"
    runtime = _ToolBatchRuntime(
        ctx=ctx,
        state=state,
        tool_registry=tool_registry,
        tool_ctx=tool_ctx,
        iteration_id=iteration_id,
        turn_id=_tool_turn_id(tool_ctx),
        permission_checker=permission_checker,
        permission_context=permission_context,
        approval_handler=approval_handler,
    )
    prepared_calls = (
        list(prepared_tool_calls)
        if prepared_tool_calls is not None
        else prepare_tool_call_sequence(state, tool_calls, tool_registry, tool_ctx)
    )

    # Codex core/src/tools/parallel.rs:281–308,374–394 starts the dispatch
    # clock before waiting for the exclusive lock. Terminal-only responses
    # make all calls ready together, even when an earlier approval blocks.
    # Register their clocks only. Admission and execution remain ordered.
    ready_at = time.monotonic()
    calls = [normalize_tool_call_event(call, fallback_id=f"tool_{index}")
             for index, call in enumerate(prepared_calls, 1)]
    for tc in calls:
        dispatches.enter_context(tool_dispatch_scope(tc, tool_registry, tool_ctx, started_at=ready_at))

    for index, tc in enumerate(calls, 1):
        gate = tool_ctx.run_context.tool_execution_gate if tool_ctx.run_context is not None else None
        admitted = gate is None or gate.admit(tc.id, len(state.tool_calls))
        if not admitted or (execution_limit is not None and index > max(0, execution_limit)):
            started_epoch = time.time()
            _tool_start_times(state)[tc.id] = started_epoch
            reason = execution_limit_reason.strip() or (
                "Tool call was not executed because the explicit per-turn tool-call budget was exhausted."
            )
            async with aclosing(_reject_tool_call(
                tc,
                auto_queue,
                _rejection_result(
                    tc,
                    reason,
                    display_summary="Tool-call budget exhausted",
                    result_kind=result_kind_for_tool(tc.name, tool_registry),
                    error_kind="execution_limit",
                    user_summary="本轮工具调用预算已耗尽。",
                    recoverable=True,
                    projection="warning",
                    model_observation=(
                        f"The {tc.name} call was not executed because the explicit "
                        "per-turn tool-call budget was exhausted. Finish with available evidence."
                    ),
                ),
                runtime=runtime,
                started_epoch=started_epoch,
                status="blocked",
            )) as child_events:
                async for ev in child_events:
                    yield ev
            continue
        started_epoch = time.time()
        _tool_start_times(state)[tc.id] = started_epoch

        invalid_reason = invalid_tool_call_guard_reason(tc, tool_registry)
        if invalid_reason:
            async with aclosing(_reject_tool_call(
                tc,
                auto_queue,
                _rejection_result(
                    tc,
                    invalid_reason,
                    display_summary="Invalid tool call",
                    result_kind="generic",
                    error_kind="validation_error",
                    user_summary="工具调用格式无效。",
                    projection="error",
                    model_observation=f"The {tc.name} call is invalid and was not executed.",
                ),
                runtime=runtime,
                started_epoch=started_epoch,
            )) as child_events:
                async for ev in child_events:
                    yield ev
            continue

        advertised_tool = _tool_for_call(tc, tool_registry)
        cached_mcp_call = isinstance(advertised_tool, MCPToolProxy) and advertised_tool._from_cached_catalog
        required_reason = "" if cached_mcp_call else missing_required_tool_argument_reason(
            state, tc, tool_registry
        )
        if required_reason:
            async with aclosing(_reject_tool_call(
                tc,
                auto_queue,
                _invalid_call_result(
                    tc,
                    required_reason,
                ),
                runtime=runtime,
                started_epoch=started_epoch,
            )) as child_events:
                async for ev in child_events:
                    yield ev
            continue

        policy_reason = toolset_policy_guard_reason(tc, tool_registry, tool_ctx)
        if policy_reason:
            async with aclosing(_reject_tool_call(
                tc,
                auto_queue,
                _rejection_result(
                    tc,
                    policy_reason,
                    display_summary="Tool unavailable",
                    result_kind=result_kind_for_tool(tc.name, tool_registry),
                    error_kind="tool_unavailable",
                    user_summary="该工具当前不在此 Agent 的可执行能力范围内。",
                    projection="status",
                    model_observation=(
                        f"The {tc.name} call was not executed because it is outside the "
                        "active tool capability surface."
                    ),
                ),
                runtime=runtime,
                started_epoch=started_epoch,
                status="blocked",
            )) as child_events:
                async for ev in child_events:
                    yield ev
            continue

        pre_tool_result = await _apply_pre_tool_hook(tc, tool_ctx)
        if pre_tool_result is not None:
            async with aclosing(_reject_tool_call(
                tc,
                auto_queue,
                pre_tool_result,
                runtime=runtime,
                started_epoch=started_epoch,
                status="blocked",
            )) as child_events:
                async for ev in child_events:
                    yield ev
            continue

        scope_guard_reason = "" if cached_mcp_call else subagent_scope_guard_reason(tc, tool_registry, tool_ctx)
        if scope_guard_reason:
            yield AgentEvent.permission_decision(
                tool_call_id=tc.id,
                tool_name=tc.name,
                decision="deny",
                source="policy",
                permission_level=PermissionLevel.ALWAYS_DENY.value,
                message=scope_guard_reason,
                capability={"allowed": False, "reason": scope_guard_reason},
                approval_policy="deny",
                matched_rule={"source": "subagent_scope", "rule": "write_scope"},
                risk="high",
                scope={
                    "workspace_scope": tool_ctx.permission.workspace_scope,
                    "boundary": "subagent_scope",
                    "task_id": tool_ctx.task_id,
                },
                expiry="policy",
                request_digest=canonical_tool_request_digest(
                    tc.name, tc.arguments or {}
                ),
            )
            async with aclosing(_reject_tool_call(
                tc,
                auto_queue,
                _rejection_result(
                    tc,
                    scope_guard_reason,
                    display_summary="Subagent scope blocked",
                    result_kind=result_kind_for_tool(tc.name, tool_registry),
                    error_kind="permission_required",
                    user_summary="该工具调用超出子 Agent 的允许范围。",
                    projection="approval",
                    model_observation=f"The {tc.name} call is outside this subagent's allowed scope.",
                ),
                runtime=runtime,
                started_epoch=started_epoch,
                status="blocked",
            )) as child_events:
                async for ev in child_events:
                    yield ev
            continue

        authorization = await _authorize_final_tool_request(
            tc,
            tool_registry=tool_registry,
            permission_checker=permission_checker,
            permission_context=permission_context,
            tool_ctx=tool_ctx,
            check_scope=True,
        )
        if (
            authorization.error
            or authorization.request is None
            or authorization.permission_decision is None
        ):
            if authorization.request is not None:
                _bind_final_tool_request(tc, authorization.request)
            async with aclosing(_reject_tool_call(
                tc,
                auto_queue,
                _rejection_result(
                    tc,
                    authorization.error or "Tool request authorization failed.",
                    display_summary="Tool request rejected",
                    result_kind=result_kind_for_tool(tc.name, tool_registry),
                    error_kind=authorization.error_kind,
                    user_summary="工具请求未通过最终授权。",
                    projection="approval"
                    if authorization.error_kind == "permission_required"
                    else "error",
                    model_observation=(
                        f"The {tc.name} call was not executed because final request authorization failed."
                    ),
                ),
                runtime=runtime,
                started_epoch=started_epoch,
                status="blocked",
            )) as child_events:
                async for ev in child_events:
                    yield ev
            continue
        final_request = authorization.request
        permission_decision = authorization.permission_decision
        _bind_final_tool_request(tc, final_request)
        perm = permission_decision.permission_level
        pre_hook_decision = (
            str(getattr(tc, "_pre_tool_hook_permission_decision", "") or "")
            .strip()
            .lower()
        )
        if pre_hook_decision == "ask" and perm == PermissionLevel.AUTO:
            # A pre-tool `ask` is an approval floor. Static
            # and capability denials below remain authoritative.
            perm = PermissionLevel.CONFIRM
        denial = (
            permission_decision.capability_reason
            if not permission_decision.capability_allowed
            else permission_decision.matched_rule
            if permission_decision.decision == "deny"
            else None
        )
        if (
            permission_decision.decision != "allow"
            and getattr(permission_context, "mode", "") != "auto"
        ):
            yield AgentEvent.permission_decision(
                tool_call_id=tc.id,
                tool_name=tc.name,
                decision=permission_decision.decision,
                source="policy",
                permission_level=perm.value,
                message=(
                    permission_decision.capability_reason
                    if not permission_decision.capability_allowed
                    else f"Denied by {permission_decision.matched_rule_source}: {permission_decision.matched_rule}"
                    if permission_decision.decision == "deny"
                    else ""
                ),
                capability={
                    "allowed": permission_decision.capability_allowed,
                    "reason": permission_decision.capability_reason,
                },
                approval_policy=permission_decision.approval_policy,
                matched_rule={
                    "source": permission_decision.matched_rule_source,
                    "rule": permission_decision.matched_rule,
                },
                risk=permission_decision.risk,
                scope=permission_decision.scope,
                expiry=permission_decision.expiry,
                request_digest=final_request.digest,
            )

        if denial or perm == PermissionLevel.ALWAYS_DENY:
            msg = denial or f"Tool '{tc.name}' is blocked by policy"
            hook_mgr = _tool_hook_manager(tool_ctx)
            permission_denied_retry = False
            if hook_mgr:
                try:
                    denied_tool_cwd = _tool_hook_cwd(tc, tool_ctx)
                    denied_kwargs: dict[str, Any] = {
                        "reason": msg,
                        "permission_level": perm.value,
                        "tool_call_id": tc.id,
                        "session_id": tool_ctx.session_id,
                        "permission_mode": tool_ctx.permission.mode,
                    }
                    if denied_tool_cwd is not None:
                        denied_kwargs["tool_cwd"] = denied_tool_cwd
                    denied_hook = await await_preflight(hook_mgr.run_permission_denied(
                        tc.name,
                        tc.arguments,
                        **denied_kwargs,
                    ), deadline=tool_ctx.deadline_monotonic, cancel_event=tool_ctx.cancel_event,
                        run_context=tool_ctx.run_context, llm=tool_ctx.llm)
                    permission_denied_retry = denied_hook.retry
                except Exception as exc:
                    logger.warning("permission_denied hook failed: %s", exc)
            async with aclosing(_reject_tool_call(
                tc,
                auto_queue,
                _rejection_result(
                    tc,
                    msg,
                    error_kind="permission_required",
                    user_summary="该工具调用被权限策略阻止。",
                    projection="approval",
                    model_observation=(
                        f"The {tc.name} call was blocked by permission policy. "
                        "The PermissionDenied hook indicated the call may be retried."
                        if permission_denied_retry
                        else f"The {tc.name} call was blocked by permission policy."
                    ),
                ),
                runtime=runtime,
                started_epoch=started_epoch,
            )) as child_events:
                async for ev in child_events:
                    yield ev
            continue

        await _emit_tool_runtime_span(
            tc,
            tool_ctx,
            event="tool.preparing",
            iteration_id=iteration_id,
            phase="tool",
            status="running",
            summary=f"Preparing {tc.name}",
            ui_visible=False,
        )

        needs_sandbox_retry_lane = (
            tc.name == "run_command"
            and not bool((tc.arguments or {}).get("run_in_background", False))
            and str(getattr(tool_ctx.permission, "approval_policy", "") or "").strip().lower() != "never"
        )
        if perm == PermissionLevel.AUTO and tc.name not in CONTROL_TOOL_NAMES and not needs_sandbox_retry_lane:
            # A queued unified exec has no process yet. Announce it at admission
            # so an interrupt cannot leave a phantom command in thread history.
            if tc.name != "exec_command":
                yield tool_call_start_event(
                    tc,
                    started_epoch=started_epoch,
                    iteration_id=iteration_id,
                    tool_registry=tool_registry,
                    turn_id=runtime.turn_id,
                    workspace_root=tool_ctx.workspace_root,
                )
            await _emit_tool_runtime_span(
                tc,
                tool_ctx,
                event="tool.queued",
                iteration_id=iteration_id,
                phase="tool",
                status="running",
                summary=f"Queued {tc.name}",
                detail="Queued for parallel execution",
                ui_visible=False,
            )
            auto_queue.append(tc)
            continue

        async with aclosing(_flush_queue(
            auto_queue,
            ctx=ctx,
            state=state,
            tool_registry=tool_registry,
            tool_ctx=tool_ctx,
            iteration_id=iteration_id,
            permission_checker=permission_checker,
            permission_context=permission_context,
            approval_handler=approval_handler,
        )) as child_events:
            async for ev in child_events:
                yield ev
        auto_queue = []

        async with aclosing(execute_serial(
            tc,
            perm=perm,
            permission_decision=permission_decision,
            permission_checker=permission_checker,
            permission_context=permission_context,
            ctx=ctx,
            state=state,
            tool_registry=tool_registry,
            tool_ctx=tool_ctx,
            approval_handler=approval_handler,
            skill_manager=skill_manager,
            iteration_id=iteration_id,
        )) as child_events:
            async for ev in child_events:
                yield ev

    async with aclosing(_flush_queue(
        auto_queue,
        ctx=ctx,
        state=state,
        tool_registry=tool_registry,
        tool_ctx=tool_ctx,
        iteration_id=iteration_id,
        permission_checker=permission_checker,
        permission_context=permission_context,
        approval_handler=approval_handler,
    )) as child_events:
        async for ev in child_events:
            yield ev


async def _maybe_retry_sandbox_denied(
    tc: ToolCallEvent,
    result_holder: list[ToolResult],
    *,
    initial_approval_source: str | None,
    permission_checker: PermissionChecker | None,
    permission_context: PermissionContext | None,
    ctx: ContextBuilder,
    state: AgentState,
    tool_registry: ToolRegistry,
    tool_ctx: ToolExecutionContext,
    approval_handler: Callable | None,
    iteration_id: str,
    turn_id: str,
    append_context_result: Callable[..., None] | None = None,
) -> AsyncIterator[AgentEvent]:
    """Codex ToolOrchestrator::run two-stage escalated retry on SandboxDenied.

    Shared by both ``execute_serial`` and ``_flush_queue`` so canonical
    ``exec_command`` (which supports parallel execution) and ``run_command``
    follow the exact same same-``call_id`` retry contract.
    """
    result = result_holder[0]
    sandbox_denied = (
        result.runtime_metadata.get("sandbox_denied")
        if isinstance(getattr(result, "runtime_metadata", None), dict)
        else None
    )
    if not (
        tc.name in SHELL_COMMAND_TOOL_NAMES
        and isinstance(sandbox_denied, dict)
        and sandbox_denied.get("denied") is True
        and not bool((tc.arguments or {}).get("run_in_background", False))
        and (tool_ctx.cancel_event is None or not tool_ctx.cancel_event.is_set())
    ):
        return

    from backend.agent.tool_orchestrator import (
        evaluate_sandbox_retry_eligibility,
        human_approval_policy_rejection,
        requires_human_approval,
        should_bypass_retry_approval,
        verify_remote_escalated_denied_reads_capability,
    )

    initial_bound = _bound_final_tool_request(tc)
    initial_native = getattr(initial_bound, "exec_policy", None)
    managed_network_active = bool(
        initial_native is not None
        and getattr(initial_native.command.policy, "network_policy", None) is not None
    ) or bool(
        tool_ctx.run_context is not None
        and getattr(tool_ctx.run_context, "network_step", None) is not None
    )
    already_requested_escalation = (
        str((tc.arguments or {}).get("sandbox_permissions") or "use_default").strip().lower()
        == "require_escalated"
    )
    should_retry, network_approval_context, retry_reason = evaluate_sandbox_retry_eligibility(
        sandbox_denied=sandbox_denied,
        permission=tool_ctx.permission,
        managed_network_active=managed_network_active,
        escalate_on_failure=not already_requested_escalation,
    )
    if not should_retry:
        return

    retry_args = {
        key: value
        for key, value in deepcopy(dict(tc.arguments or {})).items()
        if key not in {"additional_permissions", "with_escalated_permissions"}
    }
    retry_args["sandbox_permissions"] = "require_escalated"
    retry_tc = ToolCallEvent(id=tc.id, name=tc.name, arguments=retry_args)
    retry_auth = await _authorize_final_tool_request(
        retry_tc,
        tool_registry=tool_registry,
        permission_checker=permission_checker,
        permission_context=permission_context,
        tool_ctx=tool_ctx,
        check_scope=True,
    )
    if not (
        not retry_auth.error
        and retry_auth.request is not None
        and retry_auth.permission_decision is not None
        and retry_auth.permission_decision.decision != "deny"
    ):
        return

    retry_request = retry_auth.request
    retry_native = retry_request.exec_policy
    remote_cap_err = await verify_remote_escalated_denied_reads_capability(
        tool_ctx, retry_native
    )
    if remote_cap_err is not None:
        result_holder[0] = _rejection_result(
            tc,
            remote_cap_err,
            display_summary="Escalation unsupported by exec-server",
            result_kind=result_kind_for_tool(tc.name, tool_registry),
            error_kind="security_boundary",
            user_summary="远端执行器无法在保留拒绝读取限制下安全提权，已拒绝重试。",
            projection="approval",
            model_observation=remote_cap_err,
        )
        return

    retry_human_once = (
        requires_human_approval(initial_bound)
        or requires_human_approval(retry_request)
    )
    retry_strict_auto_review = bool(
        tool_ctx.permission.strict_auto_review
        or tool_ctx.permission_grants.strict_auto_review_enabled(tool_ctx.turn_id)
    )
    retry_approved = False
    retry_rejected_result: ToolResult | None = None
    bypass_retry = should_bypass_retry_approval(
        tool_ctx.permission,
        initial_approval_source=initial_approval_source,
        human_once=retry_human_once,
        strict_auto_review=retry_strict_auto_review,
        network_approval_context=network_approval_context,
    )
    if bypass_retry:
        retry_approved = True
    else:
        if retry_human_once:
            retry_human_rejection = human_approval_policy_rejection(tool_ctx)
            if retry_human_rejection is not None:
                retry_rejected_result = _rejection_result(
                    tc,
                    retry_human_rejection,
                    display_summary="Human approval required",
                    result_kind=result_kind_for_tool(tc.name, tool_registry),
                    error_kind="permission_required",
                    user_summary="受管命令策略要求人工审批，当前会话不允许人工审批。",
                    projection="approval",
                    model_observation=retry_human_rejection,
                )
        retry_hook_allowed = False
        if retry_rejected_result is None:
            retry_hook_mgr = _tool_hook_manager(tool_ctx)
            if retry_hook_mgr is not None:
                try:
                    retry_hook_tool_name, retry_hook_tool_input = _tool_hook_request(retry_tc)
                    retry_tool_cwd = _tool_hook_cwd(retry_tc, tool_ctx)
                    retry_hook_kwargs: dict[str, Any] = {
                        "reason": retry_reason,
                        "permission_level": PermissionLevel.CONFIRM.value,
                        "tool_call_id": f"{tc.id}:retry",
                        "session_id": tool_ctx.session_id,
                        "permission_mode": tool_ctx.permission.mode,
                    }
                    if retry_tool_cwd is not None:
                        retry_hook_kwargs["tool_cwd"] = retry_tool_cwd
                    retry_hook = await await_preflight(
                        retry_hook_mgr.run_permission_request(
                            retry_hook_tool_name,
                            retry_hook_tool_input,
                            **retry_hook_kwargs,
                        ),
                        deadline=tool_ctx.deadline_monotonic,
                        cancel_event=tool_ctx.cancel_event,
                        run_context=tool_ctx.run_context,
                        llm=tool_ctx.llm,
                    )
                    _record_hook_additional_contexts(retry_hook, tool_ctx)
                    if retry_hook.blocked or retry_hook.permission_decision == "deny":
                        hook_msg = (
                            retry_hook.message
                            or retry_hook.feedback
                            or "permission request blocked by hook"
                        )
                        retry_rejected_result = ToolResult(
                            content=f"Permission request blocked by hook: {hook_msg}",
                            is_error=True,
                            status="blocked",
                            error_kind="approval_rejected",
                            projection="approval",
                        )
                    elif (
                        retry_hook.permission_decision == "allow"
                        and not retry_human_once
                        and not retry_strict_auto_review
                    ):
                        retry_hook_allowed = True
                except Exception:
                    logger.exception("retry permission_request hook failed closed")
                    retry_rejected_result = _rejection_result(
                        tc,
                        f"PermissionRequest hook failed; escalated retry for '{tc.name}' was not executed.",
                        display_summary="Approval hook failed",
                        result_kind=result_kind_for_tool(tc.name, tool_registry),
                        error_kind="security_boundary",
                        user_summary="二次提权审批钩子失败，已安全拒绝。",
                        projection="approval",
                        model_observation="The retry permission hook failed, so escalated retry was not executed.",
                    )
        if retry_rejected_result is None and retry_hook_allowed:
            retry_approved = True
        elif retry_rejected_result is None:
            retry_approval = None
            retry_guardian_owned = False
            if not retry_human_once:
                from backend.agent.guardian.tool_approval import review_tool_request

                retry_approval = await review_tool_request(
                    retry_request,
                    tool_ctx,
                    tool_registry,
                    retry_reason=retry_reason,
                    require_fresh_review=True,
                )
                retry_guardian_owned = retry_approval is not None
            if retry_approval is None and approval_handler is not None:
                retry_event = AgentEvent.approval_request(
                    tool_call_id=retry_tc.id,
                    tool_name=retry_tc.name,
                    args=dict(retry_args),
                    diff=None,
                    source_agent=str(
                        tool_ctx.metadata.get("run_id")
                        or tool_ctx.metadata.get("agent_role")
                        or ""
                    ).strip(),
                    source_thread=str(
                        tool_ctx.conversation_id
                        or tool_ctx.metadata.get("conversation_id")
                        or tool_ctx.session_id
                        or ""
                    ).strip(),
                    source_tool=retry_tc.name,
                    request_digest=retry_request.digest,
                )
                retry_event.data["policy_identity"] = retry_request.policy_identity
                retry_event.data["is_retry"] = True
                retry_event.data["retry_reason"] = retry_reason
                retry_event.data["reason"] = retry_reason
                if retry_request.environment_identity is not None:
                    retry_event.data["environment_id"] = tool_ctx.environment_id
                if network_approval_context is not None:
                    retry_event.data["network_approval_context"] = dict(network_approval_context)
                if retry_native is not None:
                    retry_event.data["command"] = list(retry_native.command.policy_argv)
                    retry_event.data["display_command"] = _shell_command_text(retry_request.arguments)
                    retry_event.data["cwd"] = str(retry_native.command.cwd)
                    retry_event.data["proposed_execpolicy_amendment"] = (
                        None if retry_human_once else retry_native.amendment_array()
                    )
                    retry_event.data["available_decisions"] = retry_native.available_decisions()
                if retry_human_once:
                    import uuid

                    retry_event.data["approval_kind"] = "human_command"
                    retry_event.data["requires_human_approval"] = True
                    retry_event.data["approval_id"] = str(uuid.uuid4())
                await _emit_tool_runtime_span(
                    retry_tc,
                    tool_ctx,
                    event="approval.waiting",
                    iteration_id=iteration_id,
                    phase="approval",
                    status="running",
                    summary=f"Waiting for escalated retry approval: {tc.name}",
                    detail=retry_reason,
                    waiting_on="user",
                    blocking_reason="sandbox_retry_approval_required",
                )
                yield retry_event
                retry_approval = await _await_approval_within_turn_deadline(
                    approval_handler,
                    retry_tc,
                    tool_ctx,
                    expected_digest=retry_request.digest,
                )
            if retry_approval is not None:
                retry_action = str(retry_approval.get("action") or "").strip().lower()
                retry_decision = retry_approval.get("decision")
                if retry_decision == "abort":
                    retry_rejected_result = ToolResult(
                        content="Escalated retry was cancelled before approval; the command was not retried.",
                        is_error=True,
                        status="cancelled",
                        error_kind="approval_aborted",
                        projection="approval",
                    )
                    if tool_ctx.run_context is not None and tool_ctx.run_context.record_user_cancelled is not None:
                        tool_ctx.run_context.record_user_cancelled("user_cancelled")
                    if tool_ctx.cancel_event is not None:
                        tool_ctx.cancel_event.set()
                elif retry_action == "approve":
                    if retry_human_once:
                        post_retry_rejection = human_approval_policy_rejection(tool_ctx)
                        if post_retry_rejection is not None:
                            retry_rejected_result = _rejection_result(
                                tc,
                                post_retry_rejection,
                                display_summary="Human approval policy changed",
                                result_kind=result_kind_for_tool(tc.name, tool_registry),
                                error_kind="permission_required",
                                user_summary="受管命令策略要求人工审批，当前会话不允许人工审批。",
                                projection="approval",
                                model_observation=post_retry_rejection,
                            )
                        elif tool_ctx.cancel_event is not None and tool_ctx.cancel_event.is_set():
                            retry_rejected_result = ToolResult(
                                content="Escalated retry was cancelled before human approval settled.",
                                is_error=True,
                                status="cancelled",
                                error_kind="approval_aborted",
                                projection="approval",
                            )
                    if retry_rejected_result is None:
                        retry_approved = True
                        if (
                            not retry_guardian_owned
                            and retry_native is not None
                            and isinstance(retry_decision, dict)
                            and retry_native.proposed_amendment is not None
                            and retry_decision == {
                                "approved_execpolicy_amendment": {
                                    "proposed_execpolicy_amendment": retry_native.amendment_array()
                                }
                            }
                            and tool_ctx.run_context is not None
                            and tool_ctx.run_context.exec_policy_owner is not None
                        ):
                            async def _retry_amendment_warning(message: str) -> None:
                                if tool_ctx.emit_event is not None:
                                    await tool_ctx.emit_event(
                                        "system_notice",
                                        {
                                            "message": message,
                                            "level": "warning",
                                            "conversation_id": tool_ctx.conversation_id,
                                            "tool_call_id": tc.id,
                                            "request_digest": retry_request.digest,
                                        },
                                    )

                            await tool_ctx.run_context.exec_policy_owner.apply_approved_amendment(
                                retry_native, _retry_amendment_warning
                            )
                else:
                    guidance = str(
                        retry_approval.get("guidance")
                        or "user rejected escalated retry"
                    )
                    retry_rejected_result = ToolResult(
                        content=f"Operation rejected: {guidance}",
                        is_error=True,
                        status="cancelled" if retry_action == "cancel" else "blocked",
                        error_kind="approval_aborted" if retry_action == "cancel" else "approval_rejected",
                        projection="approval",
                    )
    if retry_rejected_result is not None:
        result_holder[0] = retry_rejected_result
        if retry_rejected_result.error_kind == "approval_aborted":
            async for event in _finalize_tool_result(
                tc, retry_rejected_result, ctx=ctx, state=state, diff=None,
                iteration_id=iteration_id, turn_id=turn_id,
                tool_ctx=tool_ctx, tool_registry=tool_registry,
                append_context_result=append_context_result,
            ):
                yield event
            raise asyncio.CancelledError
    elif retry_approved:
        approved_digests = tool_ctx.metadata.setdefault(
            "_approved_request_digests", set()
        )
        approved_digests.add(retry_request.digest)
        _bind_final_tool_request(retry_tc, retry_request)
        tc.arguments = deepcopy(dict(retry_args))
        _bind_final_tool_request(tc, retry_request)
        retry_dispatch_ctx = _context_before_dispatch(
            retry_tc, tool_ctx, tool_registry, ctx
        )
        try:
            retried = await run_tool_with_timeout(
                retry_tc,
                tool_registry,
                retry_dispatch_ctx,
                iteration_id=iteration_id,
            )
        except Exception as exc:
            retried = _execution_exception_result(exc)
        if isinstance(getattr(retried, "runtime_metadata", None), dict):
            retried.runtime_metadata["sandbox_retry_escalated"] = True
            retried.runtime_metadata["sandbox_retry_reason"] = retry_reason
        result_holder[0] = retried


async def _flush_queue(
    queue: list[ToolCallEvent],
    *,
    ctx: ContextBuilder,
    state: AgentState,
    tool_registry: ToolRegistry,
    tool_ctx: ToolExecutionContext,
    iteration_id: str = "",
    permission_checker: PermissionChecker | None = None,
    permission_context: PermissionContext | None = None,
    approval_handler: Callable | None = None,
) -> AsyncIterator[AgentEvent]:
    if not queue:
        return
    turn_id = _tool_turn_id(tool_ctx)

    def command_start(tc: ToolCallEvent) -> AgentEvent:
        return tool_call_start_event(
            tc, started_epoch=_tool_start_times(state).get(tc.id, time.time()),
            iteration_id=iteration_id, tool_registry=tool_registry, turn_id=turn_id,
            workspace_root=tool_ctx.workspace_root,
        )

    for is_concurrent, batch in batch_tool_calls(queue, tool_registry):
        if is_concurrent and len(batch) > 1:
            diffs_by_id = {
                tc.id: await _detached_tool_diff(
                    tc,
                    workspace_root=tool_ctx.workspace_root,
                    tool_ctx=tool_ctx,
                )
                for tc in batch
                if _tool_supports_diff(tc.name, tool_registry)
            }

            async def _run_parallel_tool(tc: ToolCallEvent) -> ToolResult:
                try:
                    call_context = _context_before_dispatch(tc, tool_ctx, tool_registry, ctx)
                    result = await run_tool_with_timeout(
                        tc,
                        tool_registry,
                        call_context,
                        iteration_id=iteration_id,
                    )
                except Exception as exc:
                    result = _execution_exception_result(exc)
                _invalidate_workspace_views_after_mutation(
                    tc,
                    tool_registry=tool_registry,
                )
                return result

            # Only an explicit host limit further restricts parallel calls.
            max_concurrent_tools = _parallel_tool_concurrency(len(batch))
            batch_timeout = _parallel_tool_batch_timeout()
            batch_deadline = (
                asyncio.get_running_loop().time() + batch_timeout
                if batch_timeout is not None
                else None
            )
            pending: dict[asyncio.Task[ToolResult], ToolCallEvent] = {}
            results_by_id: dict[str, ToolResult] = {}
            next_executable_index = 0
            pending_history: dict[str, tuple[str, ToolResult, dict[str, Any]]] = {}
            next_history_index = 0

            def _append_ordered_context_result(call_id: str, name: str, result: ToolResult, **scope: Any) -> None:
                # Codex records tool futures in request order while handlers
                # publish completion independently. Keep that same separation.
                nonlocal next_history_index
                pending_history[call_id] = (name, result, scope)
                while next_history_index < len(batch):
                    history_id = batch[next_history_index].id
                    if history_id not in pending_history:
                        break
                    history_name, history_result, history_scope = pending_history.pop(history_id)
                    ctx.append_tool_result(history_id, history_name, history_result, **history_scope)
                    next_history_index += 1

            def _record_batch_result(tc: ToolCallEvent, result: ToolResult) -> None:
                results_by_id[tc.id] = result

            def _harvest_batch_result(
                task: asyncio.Task[ToolResult],
                tc: ToolCallEvent,
                fallback: ToolResult,
            ) -> None:
                """Keep a result the task already produced instead of the fallback.

                Cancellation and batch timeouts race the tool that is already
                returning: the cross-transport ``yield`` above hands control to
                the event loop, so siblings routinely finish between that point
                and ``task.cancel()``.  Overwriting a settled task would report
                Cancelled for work the model can legitimately use, discarding
                evidence and forcing a retry.
                """
                if not task.done():
                    _record_batch_result(tc, fallback)
                    return
                try:
                    _record_batch_result(tc, task.result())
                except asyncio.CancelledError:
                    _record_batch_result(tc, fallback)
                except Exception as exc:
                    _record_batch_result(tc, _execution_exception_result(exc))

            async def _start_ready_tasks() -> AsyncIterator[AgentEvent]:
                nonlocal next_executable_index
                while (
                    next_executable_index < len(batch)
                    and len(pending) < max_concurrent_tools
                ):
                    tc = batch[next_executable_index]
                    if tc.name == "exec_command":
                        yield command_start(tc)
                    detail = f"Parallel batch {next_executable_index + 1}/{len(batch)}"
                    await _emit_tool_runtime_span(
                        tc,
                        tool_ctx,
                        event="tool.started",
                        iteration_id=iteration_id,
                        phase="tool",
                        status="running",
                        summary=f"Running {tc.name}",
                        detail=detail,
                        data={
                            "parallel_index": next_executable_index + 1,
                            "parallel_total": len(batch),
                        },
                    )
                    pending[asyncio.create_task(_run_parallel_tool(tc))] = tc
                    next_executable_index += 1

            async def _emit_ready_results() -> AsyncIterator[AgentEvent]:
                ready: list[tuple[ToolCallEvent, ToolResult, list[AgentEvent], list[dict[str, str]]]] = []
                for ready_tc in batch:
                    if ready_tc.id not in results_by_id:
                        continue
                    ready_result = results_by_id.pop(ready_tc.id)
                    if ready_tc.name in SHELL_COMMAND_TOOL_NAMES:
                        holder = [ready_result]
                        async for retry_ev in _maybe_retry_sandbox_denied(
                            ready_tc,
                            holder,
                            initial_approval_source=None,
                            permission_checker=permission_checker,
                            permission_context=permission_context,
                            ctx=ctx,
                            state=state,
                            tool_registry=tool_registry,
                            tool_ctx=tool_ctx,
                            approval_handler=approval_handler,
                            iteration_id=iteration_id,
                            turn_id=turn_id,
                            append_context_result=_append_ordered_context_result,
                        ):
                            yield retry_ev
                        ready_result = holder[0]
                    preextracted_node_repl_items = await preextract_node_repl_evidence(
                        ready_tc, ready_result, tool_ctx
                    )
                    events, removed = _store_final_tool_result(
                        ready_tc,
                        ready_result,
                        ctx=ctx,
                        state=state,
                        diff=None
                        if ready_result.is_error
                        else diffs_by_id.get(ready_tc.id),
                        iteration_id=iteration_id,
                        turn_id=turn_id,
                        tool_ctx=tool_ctx,
                        tool_registry=tool_registry,
                        append_context_result=_append_ordered_context_result,
                        preextracted_node_repl_items=preextracted_node_repl_items,
                    )
                    ready.append((ready_tc, ready_result, events, removed))
                for ready_tc, ready_result, events, removed in ready:
                    async for event in _emit_final_tool_result(ready_tc, ready_result, events, removed,
                            tool_ctx=tool_ctx, tool_registry=tool_registry, iteration_id=iteration_id,
                            turn_id=turn_id, buffered_output=True):
                        yield event

            try:
                async for event in _start_ready_tasks():
                    yield event
                batch_timed_out = False
                while pending:
                    wait_timeout = None
                    if batch_deadline is not None:
                        wait_timeout = max(
                            0.0, batch_deadline - asyncio.get_running_loop().time()
                        )
                        if wait_timeout <= 0:
                            batch_timed_out = True
                            break
                    done, _ = await asyncio.wait(
                        pending.keys(),
                        timeout=wait_timeout,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if not done:
                        batch_timed_out = True
                        break

                    for task in done:
                        tc = pending.pop(task)
                        try:
                            result = task.result()
                        except asyncio.CancelledError:
                            result = _parallel_fallback_result(
                                tc,
                                status="cancelled",
                                content="Cancelled: parallel tool call errored.",
                                tool_registry=tool_registry,
                                tool_ctx=tool_ctx,
                                reason="parallel_sibling_cancelled",
                                requested=True,
                            )
                        except Exception as exc:
                            result = _execution_exception_result(exc)
                        _record_batch_result(tc, result)
                    async for event in _emit_ready_results():
                        yield event

                    async for event in _start_ready_tasks():
                        yield event

                if batch_timed_out:
                    unfinished = list(pending.items())
                    batch_cleanup = await cancel_and_drain_receipt(
                        (task for task, _ in unfinished),
                        timeout=0.5,
                        label="timed out tool batch",
                        owner=tool_ctx.pending_cleanup_tasks,
                    )
                    for task, tc in unfinished:
                        _bind_parallel_cleanup_receipt(
                            tc,
                            tool_registry=tool_registry,
                            tool_ctx=tool_ctx,
                            reason="parallel_batch_timeout",
                            requested=True,
                            task=task,
                            aggregate=batch_cleanup,
                        )
                        _harvest_batch_result(
                            task,
                            tc,
                            _parallel_fallback_result(
                                tc,
                                status="timeout",
                                content="Parallel tool batch timed out before this call completed.",
                                tool_registry=tool_registry,
                                tool_ctx=tool_ctx,
                                reason="parallel_batch_timeout",
                                requested=True,
                            ),
                        )
                        pending.pop(task, None)
                    for tc in batch[next_executable_index:]:
                        _record_batch_result(
                            tc,
                            _parallel_fallback_result(
                                tc,
                                status="timeout",
                                content="Not executed because the parallel tool batch timed out.",
                                tool_registry=tool_registry,
                                tool_ctx=tool_ctx,
                                reason="parallel_batch_timeout",
                                requested=False,
                            ),
                        )
                    next_executable_index = len(batch)
                    async for event in _emit_ready_results():
                        yield event

            finally:
                # Cancel + await any still-pending tasks. Reached when the
                # generator is closed early (consumer stops iterating / interrupt
                # unwinds through the `async for`). Cancelling without awaiting
                # raises CancelledError at an arbitrary await point and the
                # coroutine's own finally (metadata restore, checkpoint cleanup)
                # may not run before the frame is gone — orphaned subprocess /
                # file handles and "Task was destroyed but it is pending!".
                cleanup_cancellation = None
                if pending:
                    cleanup = asyncio.create_task(cancel_and_drain_receipt(
                        pending,
                        timeout=0.5,
                        label="tool batch cleanup",
                        owner=tool_ctx.pending_cleanup_tasks,
                    ))
                    # Retain this single bounded drain until its per-call
                    # receipts can be stored, then propagate any interruption.
                    try:
                        batch_cleanup = await asyncio.shield(cleanup)
                    except asyncio.CancelledError as exc:
                        cleanup_cancellation = exc
                        batch_cleanup = await await_task_despite_cancellation(cleanup)
                    for task, tc in pending.items():
                        _bind_parallel_cleanup_receipt(
                            tc,
                            tool_registry=tool_registry,
                            tool_ctx=tool_ctx,
                            reason="parallel_batch_cleanup",
                            requested=True,
                            task=task,
                            aggregate=batch_cleanup,
                        )
                        if task.done() and not task.cancelled():
                            try:
                                settled = task.result()
                            except Exception as exc:
                                settled = _execution_exception_result(exc)
                            results_by_id[tc.id] = settled

                for completed_call in batch:
                    completed_result = results_by_id.pop(completed_call.id, None)
                    if completed_result is not None:
                        _store_final_tool_result(completed_call, completed_result, ctx=ctx, state=state,
                            tool_ctx=tool_ctx, iteration_id=iteration_id, turn_id=turn_id,
                            diff=None if completed_result.is_error else diffs_by_id.get(completed_call.id),
                            tool_registry=tool_registry, append_context_result=_append_ordered_context_result)

                # An interrupt can leave earlier calls without a result. Keep
                # every completed observation; normal history reconciliation
                # supplies the missing interrupted-call records on continuation.
                for history_call in batch:
                    saved = pending_history.pop(history_call.id, None)
                    if saved is not None:
                        name, result, scope = saved
                        ctx.append_tool_result(history_call.id, name, result, **scope)
                if cleanup_cancellation is not None:
                    raise cleanup_cancellation

        else:
            for tc in batch:
                if tc.name == "exec_command":
                    yield command_start(tc)
                await _emit_tool_runtime_span(
                    tc,
                    tool_ctx,
                    event="tool.started",
                    iteration_id=iteration_id,
                    phase="tool",
                    status="running",
                    summary=f"Running {tc.name}",
                )
                diff = (
                    await _detached_tool_diff(
                        tc, workspace_root=tool_ctx.workspace_root, tool_ctx=tool_ctx
                    )
                    if _tool_supports_diff(tc.name, tool_registry)
                    else None
                )
                try:
                    call_context = _context_before_dispatch(tc, tool_ctx, tool_registry, ctx)
                    result = await run_tool_with_timeout(
                        tc,
                        tool_registry,
                        call_context,
                        iteration_id=iteration_id,
                    )
                except Exception as exc:
                    result = _execution_exception_result(exc)
                if tc.name in SHELL_COMMAND_TOOL_NAMES:
                    holder = [result]
                    async for retry_ev in _maybe_retry_sandbox_denied(
                        tc,
                        holder,
                        initial_approval_source=None,
                        permission_checker=permission_checker,
                        permission_context=permission_context,
                        ctx=ctx,
                        state=state,
                        tool_registry=tool_registry,
                        tool_ctx=tool_ctx,
                        approval_handler=approval_handler,
                        iteration_id=iteration_id,
                        turn_id=turn_id,
                    ):
                        yield retry_ev
                    result = holder[0]
                _invalidate_workspace_views_after_mutation(
                    tc,
                    tool_registry=tool_registry,
                )
                async for event in _finalize_tool_result(
                    tc,
                    result,
                    ctx=ctx,
                    state=state,
                    diff=None if result.is_error else diff,
                    iteration_id=iteration_id,
                    turn_id=turn_id,
                    tool_ctx=tool_ctx,
                    tool_registry=tool_registry,
                    buffered_output=True,
                ):
                    yield event


async def _await_approval_within_turn_deadline(
    approval_handler: Callable,
    tc: ToolCallEvent,
    tool_ctx: ToolExecutionContext,
    *,
    expected_digest: str = "",
) -> dict[str, Any]:
    """Wait for an approval decision without outliving the turn's deadline.

    An approval wait is unbounded work performed on behalf of the turn, so it
    must respect the same wall-clock boundary as tool execution. Without this
    a turn whose user stepped away stays pinned on the handler's own timeout,
    long past ``max_turn_seconds``.
    """
    cancel_event = getattr(tool_ctx, "cancel_event", None)
    if cancel_event is not None and cancel_event.is_set():
        raise asyncio.CancelledError

    deadline = getattr(tool_ctx, "deadline_monotonic", None)
    remaining = None if deadline is None else float(deadline) - time.monotonic()
    if remaining is not None and remaining <= 0:
        return {
            "action": "reject",
            "guidance": (
                "The turn's time budget was exhausted before this approval was answered. "
                "The action was not performed."
            ),
        }
    approval_task = asyncio.create_task(approval_handler(tc.id))
    cancel_wait_task = (
        asyncio.create_task(cancel_event.wait()) if cancel_event is not None else None
    )
    try:
        wait_tasks = {approval_task}
        if cancel_wait_task is not None:
            wait_tasks.add(cancel_wait_task)
        done, _ = await asyncio.wait(
            wait_tasks,
            timeout=remaining,
            return_when=asyncio.FIRST_COMPLETED,
        )
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError
        if approval_task in done:
            raw_result = approval_task.result()
            if not isinstance(raw_result, dict):
                return {
                    "action": "reject",
                    "guidance": "The approval channel returned an invalid response.",
                }
            result = dict(raw_result)
            supplied_digest = str(result.get("request_digest") or "").strip()
            expected = str(expected_digest or "").strip()
            if expected and supplied_digest and supplied_digest != expected:
                return {
                    "action": "reject",
                    "guidance": (
                        "The approval response did not match the exact tool request "
                        "that was shown to the user. The action was not performed."
                    ),
                    "approval_digest_mismatch": True,
                    "request_digest": expected,
                }
            if expected:
                # A trusted server-side approval handler may omit the digest;
                # bind that response to the pending receipt here.  A client
                # supplied digest, when present, was checked above.
                result["request_digest"] = expected
            return result
        await cancel_and_drain(
            [approval_task],
            timeout=0.1,
            label=f"approval wait for {tc.name}",
        )
        if cancel_wait_task is not None and cancel_wait_task in done:
            raise asyncio.CancelledError
        return {
            "action": "reject",
            "guidance": (
                "The turn's time budget was exhausted while waiting for approval. "
                "The action was not performed."
            ),
        }
    except asyncio.CancelledError:
        await cancel_and_drain(
            [approval_task],
            timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
            label=f"cancelled approval wait for {tc.name}",
        )
        raise
    finally:
        if cancel_wait_task is not None and not cancel_wait_task.done():
            cancel_wait_task.cancel()
            await cancel_and_drain(
                [cancel_wait_task],
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"approval cancellation waiter {tc.name}",
            )


async def execute_serial(
    tc: ToolCallEvent,
    *,
    perm: PermissionLevel,
    permission_decision: PermissionDecision,
    permission_checker: PermissionChecker,
    permission_context: PermissionContext | None,
    ctx: ContextBuilder,
    state: AgentState,
    tool_registry: ToolRegistry,
    tool_ctx: ToolExecutionContext,
    approval_handler: Callable | None,
    skill_manager: Any | None,
    iteration_id: str = "",
) -> AsyncIterator[AgentEvent]:
    from backend.agent.tool_environments import execution_context_for_call

    tool_ctx = execution_context_for_call(tc, tool_ctx, _tool_for_call(tc, tool_registry))
    diff: dict[str, Any] | None = None
    turn_id = _tool_turn_id(tool_ctx)
    started_epoch = _tool_start_times(state).get(tc.id, time.time())
    tool_call_emitted = False

    def final_tool_call_event(*, status: str = "running") -> AgentEvent:
        return tool_call_start_event(
            tc,
            started_epoch=started_epoch,
            iteration_id=iteration_id,
            tool_registry=tool_registry,
            turn_id=turn_id,
            workspace_root=tool_ctx.workspace_root,
            status=status,
        )

    execution_args = deepcopy(dict(tc.arguments or {}))
    approval_args = dict(execution_args)
    if tc.name == "exit_plan_mode":
        from backend.agent.plans import current_plan_paths, read_plan

        paths = current_plan_paths(tool_ctx.permission)
        if len(paths) == 1:
            plan = read_plan(paths[0])
            approval_args = {
                **execution_args,
                **({"plan": plan} if plan is not None else {}),
                "plan_file_path": str(paths[0]),
            }
        # The plan content/path shown to the user is part of the proposal being
        # authorized, even though it is host-owned rather than model-authored.
        # Bind permission and approval to that exact payload.
        tc.arguments = dict(approval_args)
        proposal_authorization = await _authorize_final_tool_request(
            tc,
            tool_registry=tool_registry,
            permission_checker=permission_checker,
            permission_context=permission_context,
            tool_ctx=tool_ctx,
            check_scope=True,
        )
        if proposal_authorization.request is not None:
            _bind_final_tool_request(tc, proposal_authorization.request)
        proposal_denial = (
            _permission_decision_denial(proposal_authorization.permission_decision)
            if proposal_authorization.permission_decision is not None
            else ""
        )
        if (
            proposal_authorization.error
            or proposal_authorization.request is None
            or proposal_authorization.permission_decision is None
            or proposal_denial
        ):
            yield final_tool_call_event()
            tool_call_emitted = True
            result = _rejection_result(
                tc,
                proposal_authorization.error
                or proposal_denial
                or "The plan approval request could not be authorized.",
                display_summary="Plan approval rejected",
                result_kind=result_kind_for_tool(tc.name, tool_registry),
                error_kind=(
                    proposal_authorization.error_kind
                    if proposal_authorization.error
                    else "permission_required"
                ),
                user_summary="计划审批请求未通过最终授权。",
                projection="approval",
                model_observation="The plan approval request was not authorized and was not executed.",
            )
            async for event in _finalize_tool_result(
                tc,
                result,
                ctx=ctx,
                state=state,
                diff=None,
                iteration_id=iteration_id,
                turn_id=turn_id,
                tool_ctx=tool_ctx,
                tool_registry=tool_registry,
            ):
                yield event
            return
        permission_decision = proposal_authorization.permission_decision
        perm = permission_decision.permission_level
        execution_args = deepcopy(dict(tc.arguments))
        approval_args = dict(execution_args)
    declared_permission = getattr(_tool_for_call(tc, tool_registry), "permission", None)
    needs_diff_review = (
        perm == PermissionLevel.DIFF_REVIEW
        or declared_permission == PermissionLevel.DIFF_REVIEW
    )
    initial_approval_source: str | None = None

    if perm in (PermissionLevel.CONFIRM, PermissionLevel.DIFF_REVIEW):
        from backend.agent.tool_orchestrator import (
            human_approval_policy_rejection,
            requires_human_approval,
        )

        human_approval_required = requires_human_approval(_bound_final_tool_request(tc))
        if human_approval_required:
            human_rejection = human_approval_policy_rejection(tool_ctx)
            if human_rejection is not None:
                yield final_tool_call_event()
                tool_call_emitted = True
                result = _rejection_result(
                    tc,
                    human_rejection,
                    display_summary="Human approval required",
                    result_kind=result_kind_for_tool(tc.name, tool_registry),
                    error_kind="permission_required",
                    user_summary="受管命令策略要求人工审批，当前会话不允许人工审批。",
                    projection="approval",
                    model_observation=human_rejection,
                )
                async for event in _finalize_tool_result(
                    tc,
                    result,
                    ctx=ctx,
                    state=state,
                    diff=None,
                    iteration_id=iteration_id,
                    turn_id=turn_id,
                    tool_ctx=tool_ctx,
                    tool_registry=tool_registry,
                ):
                    yield event
                return
        diff = (
            await _detached_tool_diff(
                tc, workspace_root=tool_ctx.workspace_root, tool_ctx=tool_ctx
            )
            if needs_diff_review
            else None
        )
        hook_mgr = _tool_hook_manager(tool_ctx)
        hook_requested_allow = (
            str(getattr(tc, "_pre_tool_hook_permission_decision", "") or "")
            .strip()
            .lower()
            == "allow"
        )
        # A pre-tool allow can skip the tool's ordinary interactive
        # prompt, but settings ask rules, managed human checkpoints, and
        # capability floors still win.
        hook_overridable_sources = {"tool", "mode", "default", "external_checker"}
        permission_allowed_by_hook = (
            hook_requested_allow
            and not human_approval_required
            and permission_decision.matched_rule_source in hook_overridable_sources
            and permission_decision.matched_rule != "strict_auto_review"
            and tc.name != "exit_plan_mode"
        )
        if hook_mgr and not permission_allowed_by_hook and tc.name != "exit_plan_mode":
            try:
                hook_tool_name, hook_tool_input = _tool_hook_request(tc)
                perm_tool_cwd = _tool_hook_cwd(tc, tool_ctx)
                perm_hook_kwargs: dict[str, Any] = {
                    "reason": "tool requires user approval",
                    "permission_level": perm.value,
                    "tool_call_id": tc.id,
                    "session_id": tool_ctx.session_id,
                    "permission_mode": tool_ctx.permission.mode,
                }
                if perm_tool_cwd is not None:
                    perm_hook_kwargs["tool_cwd"] = perm_tool_cwd
                permission_hook = await await_preflight(hook_mgr.run_permission_request(
                    hook_tool_name,
                    hook_tool_input,
                    **perm_hook_kwargs,
                ), deadline=tool_ctx.deadline_monotonic, cancel_event=tool_ctx.cancel_event,
                    run_context=tool_ctx.run_context, llm=tool_ctx.llm)
                _record_hook_additional_contexts(permission_hook, tool_ctx)
                if (
                    permission_hook.blocked
                    or permission_hook.permission_decision == "deny"
                ):
                    message = (
                        permission_hook.message
                        or permission_hook.feedback
                        or "permission request blocked by hook"
                    )
                    yield AgentEvent.permission_decision(
                        tool_call_id=tc.id,
                        tool_name=tc.name,
                        decision=permission_hook.permission_decision or "deny",
                        permission_level=perm.value,
                        message=message,
                        capability={
                            "allowed": True,
                            "reason": "Capability boundary allows this tool call.",
                        },
                        approval_policy=perm.value,
                        matched_rule={"source": "hook", "rule": "permission_request"},
                        scope={"workspace_scope": tool_ctx.permission.workspace_scope},
                        expiry="call",
                        request_digest=_final_tool_request_digest(tc),
                    )
                    yield final_tool_call_event()
                    tool_call_emitted = True
                    result = ToolResult(
                        content=f"Permission request blocked by hook: {message}",
                        is_error=True,
                    )
                    async for event in _finalize_tool_result(
                        tc,
                        result,
                        ctx=ctx,
                        state=state,
                        diff=diff,
                        iteration_id=iteration_id,
                        turn_id=turn_id,
                        tool_ctx=tool_ctx,
                        tool_registry=tool_registry,
                    ):
                        yield event
                    return
                if isinstance(permission_hook.updated_input, dict):
                    # PermissionRequest.updatedInput is a new executable
                    # request, not a cosmetic edit. Re-run every guard and
                    # replace the old decision/digest before considering the
                    # hook's allow/ask response.
                    if tc.name == "run_command":
                        if "command" in permission_hook.updated_input:
                            tc.arguments = {
                                **tc.arguments,
                                "command": permission_hook.updated_input["command"],
                            }
                    elif tc.name == "exec_command":
                        if "command" in permission_hook.updated_input:
                            tc.arguments = {
                                **tc.arguments,
                                "cmd": permission_hook.updated_input["command"],
                            }
                    else:
                        tc.arguments = dict(permission_hook.updated_input)
                    authorization = await _authorize_final_tool_request(
                        tc,
                        tool_registry=tool_registry,
                        permission_checker=permission_checker,
                        permission_context=permission_context,
                        tool_ctx=tool_ctx,
                        check_scope=True,
                    )
                    if (
                        authorization.error
                        or authorization.request is None
                        or authorization.permission_decision is None
                    ):
                        yield final_tool_call_event()
                        tool_call_emitted = True
                        result = _rejection_result(
                            tc,
                            authorization.error
                            or "Updated tool request failed authorization.",
                            display_summary="Updated request rejected",
                            result_kind=result_kind_for_tool(tc.name, tool_registry),
                            error_kind=authorization.error_kind,
                            user_summary="审批钩子修改后的工具请求未通过完整授权。",
                            projection="approval",
                            model_observation=(
                                "The PermissionRequest hook changed the tool input, but the "
                                "new request failed final authorization and was not executed."
                            ),
                        )
                        async for event in _finalize_tool_result(
                            tc,
                            result,
                            ctx=ctx,
                            state=state,
                            diff=None,
                            iteration_id=iteration_id,
                            turn_id=turn_id,
                            tool_ctx=tool_ctx,
                            tool_registry=tool_registry,
                        ):
                            yield event
                        return
                    final_request = authorization.request
                    permission_decision = authorization.permission_decision
                    _bind_final_tool_request(tc, final_request)
                    human_approval_required = requires_human_approval(final_request)
                    if human_approval_required:
                        human_rejection = human_approval_policy_rejection(tool_ctx)
                        if human_rejection is not None:
                            yield final_tool_call_event()
                            tool_call_emitted = True
                            result = _rejection_result(
                                tc,
                                human_rejection,
                                display_summary="Human approval required",
                                result_kind=result_kind_for_tool(tc.name, tool_registry),
                                error_kind="permission_required",
                                user_summary="受管命令策略要求人工审批，当前会话不允许人工审批。",
                                projection="approval",
                                model_observation=human_rejection,
                            )
                            async for event in _finalize_tool_result(
                                tc,
                                result,
                                ctx=ctx,
                                state=state,
                                diff=None,
                                iteration_id=iteration_id,
                                turn_id=turn_id,
                                tool_ctx=tool_ctx,
                                tool_registry=tool_registry,
                            ):
                                yield event
                            return
                    perm = permission_decision.permission_level
                    execution_args = deepcopy(dict(tc.arguments))
                    approval_args = dict(execution_args)
                    declared_permission = getattr(
                        _tool_for_call(tc, tool_registry), "permission", None
                    )
                    needs_diff_review = (
                        perm == PermissionLevel.DIFF_REVIEW
                        or declared_permission == PermissionLevel.DIFF_REVIEW
                    )
                    diff = (
                        await _detached_tool_diff(
                            tc,
                            workspace_root=tool_ctx.workspace_root,
                            tool_ctx=tool_ctx,
                        )
                        if needs_diff_review
                        else None
                    )
                    yield AgentEvent.permission_decision(
                        tool_call_id=tc.id,
                        tool_name=tc.name,
                        decision=permission_decision.decision,
                        source="policy",
                        permission_level=perm.value,
                        message=(
                            permission_decision.capability_reason
                            if not permission_decision.capability_allowed
                            else permission_decision.matched_rule
                            if permission_decision.decision == "deny"
                            else "PermissionRequest input was fully re-evaluated."
                        ),
                        capability={
                            "allowed": permission_decision.capability_allowed,
                            "reason": permission_decision.capability_reason,
                        },
                        approval_policy=permission_decision.approval_policy,
                        matched_rule={
                            "source": permission_decision.matched_rule_source,
                            "rule": permission_decision.matched_rule,
                        },
                        risk=permission_decision.risk,
                        scope=permission_decision.scope,
                        expiry=permission_decision.expiry,
                        request_digest=final_request.digest,
                    )
                    updated_denial = _permission_decision_denial(permission_decision)
                    if updated_denial:
                        yield final_tool_call_event()
                        tool_call_emitted = True
                        result = _rejection_result(
                            tc,
                            updated_denial,
                            display_summary="Updated request denied",
                            result_kind=result_kind_for_tool(tc.name, tool_registry),
                            error_kind="permission_required",
                            user_summary="审批钩子修改后的请求被权限策略拒绝。",
                            projection="approval",
                            model_observation=(
                                "The PermissionRequest hook changed the input, and the refreshed "
                                "permission/capability policy denied the new request."
                            ),
                        )
                        async for event in _finalize_tool_result(
                            tc,
                            result,
                            ctx=ctx,
                            state=state,
                            diff=None,
                            iteration_id=iteration_id,
                            turn_id=turn_id,
                            tool_ctx=tool_ctx,
                            tool_registry=tool_registry,
                        ):
                            yield event
                        return
                    if (
                        perm == PermissionLevel.AUTO
                        and not human_approval_required
                        and permission_hook.permission_decision != "ask"
                    ):
                        permission_allowed_by_hook = True
                if permission_hook.has_permission_decision:
                    yield AgentEvent.permission_decision(
                        tool_call_id=tc.id,
                        tool_name=tc.name,
                        decision=permission_hook.permission_decision,
                        permission_level=perm.value,
                        message=permission_hook.permission_decision_reason
                        or permission_hook.message,
                        capability={
                            "allowed": True,
                            "reason": "Capability boundary allows this tool call.",
                        },
                        approval_policy=perm.value,
                        matched_rule={"source": "hook", "rule": "permission_request"},
                        scope={"workspace_scope": tool_ctx.permission.workspace_scope},
                        expiry="call",
                        request_digest=_final_tool_request_digest(tc),
                    )
                if permission_hook.permission_decision == "ask":
                    # Hook ask is an approval floor even when the refreshed
                    # policy would otherwise auto-allow this request.
                    perm = max(
                        (perm, PermissionLevel.CONFIRM),
                        key=lambda value: {
                            PermissionLevel.AUTO: 0,
                            PermissionLevel.CONFIRM: 1,
                            PermissionLevel.DIFF_REVIEW: 2,
                            PermissionLevel.ALWAYS_DENY: 3,
                        }[value],
                    )
                if (
                    permission_hook.permission_decision == "allow"
                    and not human_approval_required
                    and tc.name != "exit_plan_mode"
                    and permission_decision.capability_allowed
                    and permission_decision.decision != "deny"
                    and permission_decision.matched_rule_source
                    in hook_overridable_sources
                    and permission_decision.matched_rule != "strict_auto_review"
                ):
                    permission_allowed_by_hook = True
            except Exception:
                logger.exception("permission_request hook failed closed")
                yield final_tool_call_event()
                tool_call_emitted = True
                result = _rejection_result(
                    tc,
                    f"PermissionRequest hook failed; tool '{tc.name}' was not executed.",
                    display_summary="Approval hook failed",
                    result_kind=result_kind_for_tool(tc.name, tool_registry),
                    error_kind="security_boundary",
                    user_summary="审批钩子失败，操作已安全拒绝。",
                    projection="approval",
                    model_observation="The permission hook failed, so the tool call was not executed.",
                )
                async for event in _finalize_tool_result(
                    tc,
                    result,
                    ctx=ctx,
                    state=state,
                    diff=None,
                    iteration_id=iteration_id,
                    turn_id=turn_id,
                    tool_ctx=tool_ctx,
                    tool_registry=tool_registry,
                ):
                    yield event
                return
        if permission_allowed_by_hook:
            initial_approval_source = "hook"
        if permission_allowed_by_hook and not tool_call_emitted:
            yield final_tool_call_event()
            tool_call_emitted = True
        if not permission_allowed_by_hook:
            tool_ctx = execution_context_for_call(tc, tool_ctx, _tool_for_call(tc, tool_registry))
            approval_request = _bound_final_tool_request(tc)
            if approval_request is None:
                from backend.agent.tool_environments import execution_environment_identity

                captured_tool = _tool_for_call(tc, tool_registry)
                approval_request = FinalExecutableToolRequest.freeze(tc,
                    policy_identity=captured_tool.policy_identity if captured_tool is not None else tc.name,
                    environment_identity=(execution_environment_identity(tool_ctx)
                        if captured_tool is not None and captured_tool.requires_execution_environment
                        and tool_ctx.permission.environment_scope is not None else None),
                    tool_revision=str(getattr(captured_tool, "approval_revision", "") or "").strip() if captured_tool is not None else "")
                _bind_final_tool_request(tc, approval_request)
            human_approval_required = requires_human_approval(approval_request)
            if human_approval_required:
                human_rejection = human_approval_policy_rejection(tool_ctx)
                if human_rejection is not None:
                    yield final_tool_call_event()
                    tool_call_emitted = True
                    result = _rejection_result(
                        tc,
                        human_rejection,
                        display_summary="Human approval required",
                        result_kind=result_kind_for_tool(tc.name, tool_registry),
                        error_kind="permission_required",
                        user_summary="受管命令策略要求人工审批，当前会话不允许人工审批。",
                        projection="approval",
                        model_observation=human_rejection,
                    )
                    async for event in _finalize_tool_result(
                        tc,
                        result,
                        ctx=ctx,
                        state=state,
                        diff=None,
                        iteration_id=iteration_id,
                        turn_id=turn_id,
                        tool_ctx=tool_ctx,
                        tool_registry=tool_registry,
                    ):
                        yield event
                    return
            approval_event = AgentEvent.approval_request(
                tool_call_id=tc.id,
                tool_name=tc.name,
                args=approval_args,
                diff=diff,
                source_agent=str(
                    tool_ctx.metadata.get("run_id")
                    or tool_ctx.metadata.get("agent_role")
                    or ""
                ).strip(),
                source_thread=str(
                    tool_ctx.conversation_id
                    or tool_ctx.metadata.get("conversation_id")
                    or tool_ctx.session_id
                    or ""
                ).strip(),
                source_tool=tc.name,
                request_digest=_final_tool_request_digest(tc),
                network_unisolated=permission_decision.matched_rule == "network_not_isolated",
            )
            approval_event.data["policy_identity"] = approval_request.policy_identity
            if approval_request.environment_identity is not None:
                approval_event.data["environment_id"] = tool_ctx.environment_id
            if approval_request.exec_policy is not None:
                native = approval_request.exec_policy
                approval_event.data["command"] = list(native.command.policy_argv)
                approval_event.data["display_command"] = _shell_command_text(approval_request.arguments)
                approval_event.data["cwd"] = str(native.command.cwd)
                approval_event.data["reason"] = native.reason if native.reason is not None else approval_request.arguments.get("justification")
                approval_event.data["proposed_execpolicy_amendment"] = None if human_approval_required else native.amendment_array()
                approval_event.data["available_decisions"] = native.available_decisions()
                if human_approval_required:
                    import uuid

                    approval_event.data["approval_kind"] = "human_command"
                    approval_event.data["requires_human_approval"] = True
                    approval_event.data["approval_id"] = str(uuid.uuid4())
                # Source app-server retains a real planned command item before
                # its separate requestApproval. This is the frozen same-id
                # presentation; no process has started at this point.
                yield final_tool_call_event(status="pending")
            from backend.mcp.registry import MCPToolProxy

            captured_mcp_tool = _tool_for_call(tc, tool_registry)
            if isinstance(captured_mcp_tool, MCPToolProxy):
                approval_event.data["mcp_approval"] = captured_mcp_tool.approval_snapshot()
            from backend.tools.browser_control_tool import BrowserControlTool
            if isinstance(captured_mcp_tool, BrowserControlTool) and captured_mcp_tool.requires_strict_approval:
                approval_event.data["mcp_approval"] = captured_mcp_tool.browser_site_tool_approval()
                approval_event.data["strict_auto_review"] = True
            if (
                not human_approval_required
                and (tool_ctx.permission.strict_auto_review or tool_ctx.permission_grants.strict_auto_review_enabled(tool_ctx.turn_id))
                and tc.name in {"run_command", "exec_command", "apply_patch", "write_file", "edit_file"}
            ):
                approval_event.data["strict_auto_review"] = True
            core_approval_keys: tuple[str, ...] = ()
            core_approval_store = getattr(tool_ctx.permission_grants, "approval_store", None)
            core_cache_eligible = (
                core_approval_store is not None
                and not human_approval_required
                and not approval_event.data.get("strict_auto_review")
                and tc.name not in {"exit_plan_mode", "request_permissions"}
                and not isinstance(captured_mcp_tool, MCPToolProxy)
                and not (isinstance(captured_mcp_tool, BrowserControlTool) and captured_mcp_tool.requires_strict_approval)
                and (
                    approval_request.exec_policy is None
                    or getattr(approval_request.exec_policy, "kind", "") != "needs_human_approval"
                )
            )
            if core_cache_eligible:
                from backend.permissions.approval_store import (
                    build_command_approval_key,
                    build_file_approval_keys,
                    extract_file_change_target_paths,
                )

                policy_parts: list[str] = []
                me = getattr(tool_ctx, "model_execution", None)
                cfg_stack = getattr(getattr(me, "config", None), "config_layer_stack", None) if me is not None else None
                if cfg_stack is not None:
                    stack_fp = str(getattr(cfg_stack, "fingerprint", "") or "")
                    if stack_fp:
                        policy_parts.append(stack_fp)
                rc = getattr(tool_ctx, "run_context", None)
                ep_owner = getattr(rc, "exec_policy_owner", None) if rc is not None else None
                if ep_owner is not None:
                    import hashlib as _hashlib

                    ep_rev = getattr(ep_owner, "revision", None)
                    ep_sources = getattr(ep_owner, "sources", None) or ()
                    src_sig_parts: list[str] = []
                    for s in ep_sources:
                        s_path = getattr(s, "path", s.get("path", "") if isinstance(s, dict) else "")
                        s_raw = getattr(
                            s,
                            "contents",
                            getattr(
                                s,
                                "digest",
                                getattr(s, "sha256", s.get("contents", "") if isinstance(s, dict) else ""),
                            ),
                        )
                        s_hash = _hashlib.sha256(str(s_raw or "").encode("utf-8")).hexdigest()[:16]
                        src_sig_parts.append(f"{s_path}:{s_hash}")
                    ep_req_rules = getattr(ep_owner, "_requirements_rules", None)
                    req_hash = (
                        _hashlib.sha256(str(ep_req_rules).encode("utf-8")).hexdigest()[:16]
                        if ep_req_rules is not None
                        else ""
                    )
                    ep_prefixes = getattr(ep_owner, "_approved_prefixes", ()) or ()
                    pref_hash = (
                        _hashlib.sha256(repr(ep_prefixes).encode("utf-8")).hexdigest()[:16]
                        if ep_prefixes
                        else ""
                    )
                    policy_parts.append(f"ep:{ep_rev}:{','.join(src_sig_parts)}:{req_hash}:{pref_hash}")
                policy_fp = "|".join(policy_parts)
                if tc.name in SHELL_COMMAND_TOOL_NAMES:
                    req_args = approval_request.arguments or {}
                    if approval_request.exec_policy is not None:
                        native_cmd = approval_request.exec_policy.command
                        cmd_argv = list(native_cmd.policy_argv)
                        cmd_exe = cmd_argv[0] if cmd_argv else ""
                        cmd_cwd = str(native_cmd.cwd)
                        sb_perms = str(getattr(native_cmd, "sandbox_permissions", None) or req_args.get("sandbox_permissions") or "use_default")
                    else:
                        raw_cmd = _shell_command_text(req_args)
                        cmd_argv = list(raw_cmd) if isinstance(raw_cmd, (list, tuple)) else str(raw_cmd)
                        cmd_exe = cmd_argv[0] if isinstance(cmd_argv, list) and cmd_argv else ""
                        cmd_cwd = str(req_args.get("cwd") or req_args.get("workdir") or tool_ctx.workspace_root or "")
                        sb_perms = str(req_args.get("sandbox_permissions") or "use_default")
                    core_approval_keys = (
                        build_command_approval_key(
                            environment_id=tool_ctx.environment_id,
                            executable=cmd_exe,
                            command=cmd_argv,
                            cwd=cmd_cwd,
                            tty=bool(req_args.get("tty", False)),
                            sandbox_permissions=sb_perms,
                            additional_permissions=req_args.get("additional_permissions"),
                            policy_fingerprint=policy_fp,
                        ),
                    )
                elif tc.name in {"apply_patch", "write_file", "edit_file"}:
                    target_paths = extract_file_change_target_paths(
                        tc.name,
                        approval_request.arguments or {},
                        diff=diff if isinstance(diff, dict) else None,
                    )
                    if target_paths:
                        core_approval_keys = build_file_approval_keys(
                            target_paths,
                            environment_id=tool_ctx.environment_id,
                            workspace_root=tool_ctx.workspace_root,
                        )
            if human_approval_required:
                approval = None
                guardian_owned_approval = False
            else:
                from backend.agent.guardian.tool_approval import review_tool_request
                approval = await review_tool_request(approval_request, tool_ctx, tool_registry)
                guardian_owned_approval = approval is not None
            core_store_hit = False
            if (
                approval is None
                and core_cache_eligible
                and core_approval_keys
                and core_approval_store is not None
                and core_approval_store.is_approved(core_approval_keys)
            ):
                core_store_hit = True
                approval = {
                    "action": "approve",
                    "decision": "approved",
                    "session_approved": True,
                    "request_digest": _final_tool_request_digest(tc),
                }
            if approval is None:
                await _emit_tool_runtime_span(tc, tool_ctx, event="approval.waiting",
                    iteration_id=iteration_id, phase="approval", status="running",
                    summary=f"Waiting for approval: {tc.name}",
                    detail="Awaiting explicit approval before this tool can run",
                    waiting_on="user", blocking_reason="approval_required")
                yield approval_event
            if approval is not None or approval_handler:
                if approval is None:
                    approval = await _await_approval_within_turn_deadline(
                        approval_handler,
                        tc,
                        tool_ctx,
                        expected_digest=_final_tool_request_digest(tc),
                    )
                if not approval_request.matches_arguments(tc.arguments or {}):
                    # Restore the immutable proposal so neither the rejection
                    # evidence nor a later callback can accidentally adopt the
                    # unapproved mutation.
                    _bind_final_tool_request(tc, approval_request)
                    yield final_tool_call_event()
                    tool_call_emitted = True
                    result = _rejection_result(
                        tc,
                        (
                            "Tool arguments changed while approval was pending. "
                            "The changed request was not executed; submit it again for approval."
                        ),
                        display_summary="Approval became stale",
                        result_kind=result_kind_for_tool(tc.name, tool_registry),
                        error_kind="approval_stale",
                        user_summary="等待审批期间工具参数发生变化，操作已拒绝。",
                        projection="approval",
                        model_observation=(
                            "The tool request changed while awaiting approval. It was not executed; "
                            "issue a new call if the changed action is still needed."
                        ),
                    )
                    async for event in _finalize_tool_result(
                        tc,
                        result,
                        ctx=ctx,
                        state=state,
                        diff=diff,
                        iteration_id=iteration_id,
                        turn_id=turn_id,
                        tool_ctx=tool_ctx,
                        tool_registry=tool_registry,
                    ):
                        yield event
                    return
                if approval_request.exec_policy is not None and not guardian_owned_approval:
                    native_choice = approval.get("decision", "approved" if approval.get("action") == "approve" else None)
                    if native_choice is not None and native_choice not in approval_request.exec_policy.available_decisions():
                        approval = {**approval, "action": "invalid_execpolicy_decision"}
                    elif native_choice == "abort":
                        result = ToolResult(
                            content="Command execution was cancelled before approval; the command was not executed.",
                            is_error=True,
                            status="cancelled",
                            error_kind="approval_aborted",
                            projection="approval",
                        )
                        async for event in _finalize_tool_result(
                            tc, result, ctx=ctx, state=state, diff=None,
                            iteration_id=iteration_id, turn_id=turn_id,
                            tool_ctx=tool_ctx, tool_registry=tool_registry,
                        ):
                            yield event
                        if tool_ctx.run_context.record_user_cancelled is not None:
                            tool_ctx.run_context.record_user_cancelled("user_cancelled")
                        if tool_ctx.cancel_event is not None:
                            tool_ctx.cancel_event.set()
                        raise asyncio.CancelledError
                if approval.get("action") in {"reject", "cancel"}:
                    guidance = approval.get("guidance", "user rejected this action")
                    if approval.get("action") == "reject":
                        from backend.permissions.denial_memory import record_denied_write_targets

                        record_denied_write_targets(tool_ctx.permission, tc.name, tc.arguments or {},
                            workspace_root=tool_ctx.workspace_root, command_cwd=_captured_command_cwd(approval_request))
                    yield final_tool_call_event()
                    tool_call_emitted = True
                    result = ToolResult(
                        content=f"Operation rejected: {guidance}", is_error=True,
                        status="cancelled" if approval.get("action") == "cancel" else "blocked",
                        error_kind="approval_aborted" if approval.get("action") == "cancel" else "approval_rejected",
                        projection="approval",
                    )
                    # Preserve the proposed diff on rejection so the UI can show what
                    # would have been applied so the UI can show the rejected edit.
                    async for event in _finalize_tool_result(
                        tc,
                        result,
                        ctx=ctx,
                        state=state,
                        diff=diff,
                        iteration_id=iteration_id,
                        turn_id=turn_id,
                        tool_ctx=tool_ctx,
                        tool_registry=tool_registry,
                    ):
                        yield event
                    return
                action = str(approval.get("action") or "").strip().lower()
                native = approval_request.exec_policy
                accepted_amendment = approval.get("decision") if isinstance(approval.get("decision"), dict) else None
                if accepted_amendment is not None and native is not None:
                    expected_amendment = {"approved_execpolicy_amendment": {
                        "proposed_execpolicy_amendment": native.amendment_array()}}
                    if native.proposed_amendment is None or accepted_amendment != expected_amendment:
                        action = "invalid_execpolicy_amendment"
                if action not in {"approve", "partial"}:
                    yield final_tool_call_event()
                    tool_call_emitted = True
                    result = _rejection_result(
                        tc,
                        "Approval response did not contain an explicit approve decision.",
                        display_summary="Invalid approval response",
                        result_kind=result_kind_for_tool(tc.name, tool_registry),
                        error_kind="approval_invalid",
                        user_summary="审批响应无效，操作未执行。",
                        projection="approval",
                        model_observation="The approval response was invalid, so the tool was not executed.",
                    )
                    async for event in _finalize_tool_result(
                        tc,
                        result,
                        ctx=ctx,
                        state=state,
                        diff=diff,
                        iteration_id=iteration_id,
                        turn_id=turn_id,
                        tool_ctx=tool_ctx,
                        tool_registry=tool_registry,
                    ):
                        yield event
                    return

                if approval_request.prepared_tool is None and tool_registry is not None:
                    live_tool = tool_registry.get_tool(tc.name)
                    live_identity = live_tool.policy_identity if live_tool is not None else ""
                    live_revision = (
                        str(getattr(live_tool, "approval_revision", "") or "").strip()
                        if live_tool is not None
                        else ""
                    )
                    if (
                        live_tool is None
                        or (approval_request.policy_identity and live_identity != approval_request.policy_identity)
                        or (approval_request.tool_revision and live_revision != approval_request.tool_revision)
                    ):
                        yield final_tool_call_event()
                        tool_call_emitted = True
                        result = _rejection_result(
                            tc,
                            (
                                "The tool definition changed while approval was pending. "
                                "The changed tool was not executed; submit the action again for approval."
                            ),
                            display_summary="Approval became stale",
                            result_kind=result_kind_for_tool(tc.name, tool_registry),
                            error_kind="approval_stale",
                            user_summary="等待审批期间工具定义发生变化，操作已拒绝。",
                            projection="approval",
                            model_observation=(
                                "The tool registration changed while awaiting approval. It was not executed; "
                                "issue a new call if the action is still needed."
                            ),
                        )
                        async for event in _finalize_tool_result(
                            tc,
                            result,
                            ctx=ctx,
                            state=state,
                            diff=diff,
                            iteration_id=iteration_id,
                            turn_id=turn_id,
                            tool_ctx=tool_ctx,
                            tool_registry=tool_registry,
                        ):
                            yield event
                        return

                generic_updated_input = approval.get("updated_input")
                if generic_updated_input is None:
                    generic_updated_input = approval.get("updatedInput")
                if tc.name != "exit_plan_mode" and generic_updated_input is not None:
                    yield final_tool_call_event()
                    tool_call_emitted = True
                    result = _rejection_result(
                        tc,
                        (
                            "The approval response proposed different tool arguments. "
                            "A new approval request is required for the changed action."
                        ),
                        display_summary="Changed request needs approval",
                        result_kind=result_kind_for_tool(tc.name, tool_registry),
                        error_kind="approval_stale",
                        user_summary="审批响应修改了工具参数，需要重新发起审批。",
                        projection="approval",
                        model_observation=(
                            "The user changed the proposed tool input. Do not execute it under the old "
                            "approval; issue a new tool call with the changed arguments."
                        ),
                    )
                    async for event in _finalize_tool_result(
                        tc,
                        result,
                        ctx=ctx,
                        state=state,
                        diff=diff,
                        iteration_id=iteration_id,
                        turn_id=turn_id,
                        tool_ctx=tool_ctx,
                        tool_registry=tool_registry,
                    ):
                        yield event
                    return

                if tc.name == "exit_plan_mode":
                    approval_request.apply(tc)
                    edited_plan = approval.get("plan") or approval.get("updated_plan")
                    if isinstance(edited_plan, str):
                        tc.arguments = {**tc.arguments, "plan": edited_plan}
                    approved_prompts = approval.get("command_prompts")
                    if isinstance(approved_prompts, list):
                        tc.arguments = {
                            **tc.arguments,
                            "command_prompts": approved_prompts,
                        }
                if approval.get("action") == "partial":
                    decisions = approval.get("decisions", {})
                    rejected = [
                        str(path)
                        for path, decision in decisions.items()
                        if decision == "rejected"
                    ]
                    if rejected:
                        from backend.permissions.denial_memory import normalized_denied_path

                        # Nothing was written; the files the user rejected stay
                        # declined, as a plain reject would have recorded.
                        denial_base = Path(tool_ctx.workspace_root) if tool_ctx.workspace_root else None
                        tool_ctx.permission.denied_write_paths.update(
                            normalized for normalized in (normalized_denied_path(path, denial_base) for path in rejected)
                            if normalized
                        )
                        approved = [
                            str(path)
                            for path, decision in decisions.items()
                            if decision == "approved"
                        ]
                        guidance = str(approval.get("guidance") or "").strip()
                        result = ToolResult(
                            content=(
                                "Operation rejected because tool approvals are atomic. "
                                "No files were changed. "
                                + (
                                    f"Approved files may be proposed again separately: {', '.join(approved)}. "
                                    if approved
                                    else ""
                                )
                                + f"Rejected files: {', '.join(rejected)}."
                                + (f" User guidance: {guidance}" if guidance else "")
                            ),
                            is_error=True,
                        )
                        async for event in _finalize_tool_result(
                            tc,
                            result,
                            ctx=ctx,
                            state=state,
                            diff=diff,
                            iteration_id=iteration_id,
                            turn_id=turn_id,
                            tool_ctx=tool_ctx,
                            tool_registry=tool_registry,
                        ):
                            yield event
                        return

                if tc.name == "exit_plan_mode":
                    edited_authorization = await _authorize_final_tool_request(
                        tc,
                        tool_registry=tool_registry,
                        permission_checker=permission_checker,
                        permission_context=permission_context,
                        tool_ctx=tool_ctx,
                        check_scope=True,
                    )
                    if edited_authorization.request is not None:
                        _bind_final_tool_request(tc, edited_authorization.request)
                    edited_denial = (
                        _permission_decision_denial(
                            edited_authorization.permission_decision
                        )
                        if edited_authorization.permission_decision is not None
                        else ""
                    )
                    if (
                        edited_authorization.error
                        or edited_authorization.request is None
                        or edited_authorization.permission_decision is None
                        or edited_denial
                    ):
                        yield final_tool_call_event()
                        tool_call_emitted = True
                        result = _rejection_result(
                            tc,
                            edited_authorization.error
                            or edited_denial
                            or "The edited plan request failed authorization.",
                            display_summary="Edited plan rejected",
                            result_kind=result_kind_for_tool(tc.name, tool_registry),
                            error_kind=(
                                edited_authorization.error_kind
                                if edited_authorization.error
                                else "permission_required"
                            ),
                            user_summary="用户编辑后的计划请求未通过完整授权。",
                            projection="approval",
                            model_observation=(
                                "The user-edited plan failed final authorization and was not executed."
                            ),
                        )
                        async for event in _finalize_tool_result(
                            tc,
                            result,
                            ctx=ctx,
                            state=state,
                            diff=None,
                            iteration_id=iteration_id,
                            turn_id=turn_id,
                            tool_ctx=tool_ctx,
                            tool_registry=tool_registry,
                        ):
                            yield event
                        return
                    permission_decision = edited_authorization.permission_decision
                    perm = permission_decision.permission_level
                    execution_args = deepcopy(dict(tc.arguments))
                    diff = (
                        await _detached_tool_diff(
                            tc,
                            workspace_root=tool_ctx.workspace_root,
                            tool_ctx=tool_ctx,
                        )
                        if _tool_supports_diff(tc.name, tool_registry) or perm == PermissionLevel.DIFF_REVIEW
                        else None
                    )
                    approved_prompts = tc.arguments.get("command_prompts")
                    if isinstance(approved_prompts, list):
                        prompt_setter = (
                            tool_ctx.run_context.command_prompt_allow_rules_setter
                            if tool_ctx.run_context is not None
                            else None
                        )
                        if callable(prompt_setter):
                            prompts = [
                                str(item.get("prompt") or "").strip()
                                for item in approved_prompts
                                if isinstance(item, dict)
                                and item.get("tool") == "run_command"
                                and str(item.get("prompt") or "").strip()
                            ]
                            setter_result = prompt_setter(
                                prompts,
                                source="exit_plan_mode.command_prompts",
                            )
                            if inspect.isawaitable(setter_result):
                                await setter_result
                            if isinstance(tool_ctx.metadata, dict) and tc.id:
                                tool_ctx.metadata["_applied_exit_plan_command_prompts_call_id"] = tc.id

                if human_approval_required and action in {"approve", "partial"}:
                    post_human_rejection = human_approval_policy_rejection(tool_ctx)
                    if post_human_rejection is not None:
                        yield final_tool_call_event()
                        tool_call_emitted = True
                        result = _rejection_result(
                            tc,
                            post_human_rejection,
                            display_summary="Human approval policy changed",
                            result_kind=result_kind_for_tool(tc.name, tool_registry),
                            error_kind="permission_required",
                            user_summary="受管命令策略要求人工审批，当前会话不允许人工审批。",
                            projection="approval",
                            model_observation=post_human_rejection,
                        )
                        async for event in _finalize_tool_result(
                            tc,
                            result,
                            ctx=ctx,
                            state=state,
                            diff=None,
                            iteration_id=iteration_id,
                            turn_id=turn_id,
                            tool_ctx=tool_ctx,
                            tool_registry=tool_registry,
                        ):
                            yield event
                        return
                    if tool_ctx.cancel_event is not None and tool_ctx.cancel_event.is_set():
                        result = ToolResult(
                            content="Command execution was cancelled before human approval settled; the command was not executed.",
                            is_error=True,
                            status="cancelled",
                            error_kind="approval_aborted",
                            projection="approval",
                        )
                        async for event in _finalize_tool_result(
                            tc, result, ctx=ctx, state=state, diff=None,
                            iteration_id=iteration_id, turn_id=turn_id,
                            tool_ctx=tool_ctx, tool_registry=tool_registry,
                        ):
                            yield event
                        raise asyncio.CancelledError

                initial_approval_source = "guardian" if guardian_owned_approval else "user"

                if native is not None and accepted_amendment is not None:
                    async def amendment_warning(message: str) -> None:
                        if tool_ctx.emit_event is not None:
                            await tool_ctx.emit_event("system_notice", {"message": message, "level": "warning",
                                "conversation_id": tool_ctx.conversation_id, "tool_call_id": tc.id,
                                "request_digest": approval_request.digest})
                    await tool_ctx.run_context.exec_policy_owner.apply_approved_amendment(native, amendment_warning)
                final_digest = _final_tool_request_digest(tc)
                args_unchanged = (
                    final_digest == approval_request.digest
                    and tc.arguments == approval_request.arguments
                )
                if (
                    not core_store_hit
                    and not guardian_owned_approval
                    and core_cache_eligible
                    and core_approval_keys
                    and core_approval_store is not None
                    and action == "approve"
                    and args_unchanged
                    and (
                        approval.get("persist") is True
                        or approval.get("remember_for_session") is True
                        or approval.get("decision") == "approved_for_session"
                    )
                ):
                    core_approval_store.approve_for_session(core_approval_keys)

                # Only the final, fully approved request owns approval evidence.
                # Atomic rejection and edited-input validation above must finish
                # before catastrophic command checks can consume this digest.
                approved_digests = tool_ctx.metadata.setdefault(
                    "_approved_request_digests", set()
                )
                approved_digests.add(final_digest)
                if action in {"approve", "partial"}:
                    from backend.permissions.denial_memory import discard_denied_write_targets

                    discard_denied_write_targets(tool_ctx.permission, tc.name, tc.arguments or {},
                        workspace_root=tool_ctx.workspace_root, command_cwd=_captured_command_cwd(approval_request))
                if isinstance(captured_mcp_tool, MCPToolProxy):
                    from backend.mcp.approval import apply_mcp_approval

                    await apply_mcp_approval(captured_mcp_tool, approval, tool_ctx.run_context)

                if not tool_call_emitted:
                    yield final_tool_call_event()
                    tool_call_emitted = True
            else:
                # The centralized policy asked for approval and this entry
                # point has nobody to ask. Fail closed for every such call,
                # including unknown/open-world MCP tools whose side effects
                # cannot be classified reliably. Unattended callers opt out
                # explicitly with permission mode "bypass".
                result = _rejection_result(
                    tc,
                    (
                        f"Tool '{tc.name}' requires approval, "
                        "but this run has no approval channel. Configure permission mode "
                        "'bypass' for unattended runs, or run it from a session that can "
                        "prompt the user."
                    ),
                    display_summary="Approval unavailable",
                    result_kind=result_kind_for_tool(tc.name, tool_registry),
                    error_kind="permission_required",
                    user_summary="该操作需要审批，但当前运行没有审批入口。",
                    projection="approval",
                    model_observation=(
                        f"The {tc.name} call was not executed: it requires approval and this "
                        "run cannot prompt anyone. Continue with actions that do not need approval."
                    ),
                )
                yield final_tool_call_event()
                tool_call_emitted = True
                async for event in _finalize_tool_result(
                    tc,
                    result,
                    ctx=ctx,
                    state=state,
                    diff=diff,
                    iteration_id=iteration_id,
                    turn_id=turn_id,
                    tool_ctx=tool_ctx,
                    tool_registry=tool_registry,
                ):
                    yield event
                return

    if not tool_call_emitted:
        yield final_tool_call_event()
        tool_call_emitted = True

    if diff is None and _tool_supports_diff(tc.name, tool_registry):
        diff = await _detached_tool_diff(
            tc, workspace_root=tool_ctx.workspace_root, tool_ctx=tool_ctx
        )

    await _emit_tool_runtime_span(
        tc,
        tool_ctx,
        event="tool.started",
        iteration_id=iteration_id,
        phase="tool",
        status="running",
        summary=f"Running {tc.name}",
    )

    control_router = ControlToolRouter(
        state=state,
        approval_handler=approval_handler,
        skill_manager=skill_manager,
        tool_context=tool_ctx,
        available_modes=tool_registry.get_tool("request_user_input").available_modes if tc.name == "request_user_input" else ("plan",),
        hook_manager=_tool_hook_manager(tool_ctx),
        await_response=(
            (
                lambda control_tc: _await_approval_within_turn_deadline(
                    approval_handler,
                    control_tc,
                    tool_ctx,
                )
            )
            if approval_handler is not None
            else None
        ),
    )
    routed = None
    async with aclosing(control_router.run(tc)) as control_events:
        async for update in control_events:
            if isinstance(update, AgentEvent):
                yield update
            else:
                routed = update
    if routed is not None:
        result = routed.result
    else:
        tool_ctx = _context_before_dispatch(tc, tool_ctx, tool_registry, ctx)
        try:
            result = await run_tool_with_timeout(
                tc, tool_registry, tool_ctx, iteration_id=iteration_id
            )
        except Exception as exc:
            result = _execution_exception_result(exc)

        # Codex ToolOrchestrator::run two-stage escalated retry on SandboxDenied
        # (`orchestrator.rs:389-632`), shared by both run_command and exec_command.
        if tc.name in SHELL_COMMAND_TOOL_NAMES:
            retry_holder = [result]
            async for retry_ev in _maybe_retry_sandbox_denied(
                tc,
                retry_holder,
                initial_approval_source=initial_approval_source,
                permission_checker=permission_checker,
                permission_context=permission_context,
                ctx=ctx,
                state=state,
                tool_registry=tool_registry,
                tool_ctx=tool_ctx,
                approval_handler=approval_handler,
                iteration_id=iteration_id,
                turn_id=turn_id,
            ):
                yield retry_ev
            result = retry_holder[0]

    _invalidate_workspace_views_after_mutation(
        tc,
        tool_registry=tool_registry,
    )

    async for event in _finalize_tool_result(
        tc,
        result,
        ctx=ctx,
        state=state,
        diff=None if result.is_error else diff,
        iteration_id=iteration_id,
        turn_id=turn_id,
        tool_ctx=tool_ctx,
        tool_registry=tool_registry,
        prefix_events=routed.events if routed is not None else None,
    ):
        yield event
