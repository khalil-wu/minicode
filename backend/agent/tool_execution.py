from __future__ import annotations

import asyncio
import base64
from copy import deepcopy
import inspect
import difflib
import hashlib
import json
import logging
import os
import time
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any

from backend.atomic_io import canonical_file_path_key, canonical_path_mapping_key
from backend.artifact.media import AUDIO_MEDIA_EXTENSIONS
from backend.agent.context import ContextBuilder
from backend.agent.context_window import CONTEXT_TOOL_NAMES
from backend.agent.loop_preflight import PhaseDeadlineExceeded, await_preflight
from backend.agent.lifecycle_observer import resolve_lifecycle_runtime
from backend.agent.final_tool_request import (
    FinalExecutableToolRequest,
    canonical_tool_request_digest,
    executable_tool_for_call as _tool_for_call,
)
from backend.tools.contracts import EvidenceRecord
from backend.tools.base import (
    FatalToolError,
    execution_exception_result as _execution_exception_result,
)
from backend.agent.message import AgentEvent
from backend.agent.runtime_spans import runtime_span_from_tool_context
from backend.agent.tool_execution_guardrails import (
    rejection_result as _rejection_result,
)
from backend.agent.state import AgentState
from backend.agent.tool_events import (
    status_for_result,
    tool_start_times as _tool_start_times,
)
from backend.agent.tool_issues import classify_tool_issue
from backend.tools.catalog import tool_spec_for, tool_spec_from_instance
from backend.agent.control_tools import CONTROL_TOOL_NAMES
from backend.async_cleanup import (
    CANCELLATION_DRAIN_TIMEOUT_SECONDS,
    cancel_and_drain_receipt,
)
from backend.agent.tool_projection import (
    display_summary_for_result,
    projection_for_tool,
    result_kind_for_tool,
)
from backend.agent.tool_runtime import (
    resolve_tool_timeout as _resolve_tool_timeout,
    tool_is_idempotent as _tool_is_idempotent,
    tool_mutates as _tool_mutates,
    tool_side_effect_kind as _tool_side_effect_kind,
)
from backend.llm.base import ToolCallEvent
from backend.hooks.manager import HookResult
from backend.permissions.checker import (
    PermissionChecker,
    evaluate_permission_decision,
)
from backend.permissions.context import (
    PermissionContext,
    PermissionDecision,
    ToolExecutionContext,
)
from backend.permissions.review import (
    generate_edit_diff_payload,
    generate_file_diff_payload,
)
from backend.tools.base import (
    PermissionLevel,
    PostToolUseOutput,
    ToolResult,
    artifact_owner_workspace_root,
    validate_tool_input,
)
from backend.tools.registry import ToolRegistry

logger = logging.getLogger(__name__)


class _WorkspaceTargetPathError(ValueError):
    """Raised when an executable mutation target cannot be proven in scope."""


def argument_has_value(args: Mapping[str, Any] | Any, field: str) -> bool:
    if not isinstance(args, Mapping):
        return False
    if field not in args or args.get(field) is None:
        return False
    return True


def task_parallel_tasks_have_value(args: dict[str, Any] | None) -> bool:
    if not isinstance(args, Mapping):
        return False
    raw_tasks = args.get("parallel_tasks")
    if not isinstance(raw_tasks, list) or len(raw_tasks) < 2:
        return False
    valid = [
        item
        for item in raw_tasks
        if isinstance(item, dict)
        and argument_has_value(item, "description")
        and argument_has_value(item, "prompt")
    ]
    return len(valid) >= 2


def _tool_supports_diff(tool_name: str, tool_registry: ToolRegistry) -> bool:
    tool = tool_registry.get_tool(tool_name)
    return bool(tool is not None and tool.permission == PermissionLevel.DIFF_REVIEW)


# Tools whose execution overwrites workspace content through a declared path
# must have a recovery checkpoint before the first side effect, regardless of
# their approval level. notebook_edit is a full-file overwrite primitive just
# like write_file/edit_file; its CONFIRM approval level is an interaction
# choice, not a reason to skip the restore boundary.
_CHECKPOINT_TOOL_NAMES = {"notebook_edit"}


def _tool_requires_checkpoint(tool_name: str, tool_registry: ToolRegistry) -> bool:
    if tool_name in _CHECKPOINT_TOOL_NAMES:
        return True
    return _tool_supports_diff(tool_name, tool_registry)


def _tool_streams_output(tool_name: str, tool_registry: ToolRegistry) -> bool:
    tool = tool_registry.get_tool(tool_name)
    return bool(tool is not None and getattr(tool, "streams_output", False))


# The inline artifact preview follows the shared tool-result contract below.
# Do not introduce a second, tool-execution-specific preview threshold here.
SKIP_FORCED_ARTIFACT_TOOL_NAMES = {"read_artifact"}


def _tool_turn_id(tool_ctx: ToolExecutionContext) -> str:
    metadata = tool_ctx.metadata if isinstance(tool_ctx.metadata, dict) else {}
    # QueryEngine's run_id is the typed turn identity stamped by
    # EventEnvelope. assistant_message_id is only the transport target.
    return str(
        metadata.get("run_id")
        or metadata.get("turn_id")
        or metadata.get("assistant_message_id")
        or ""
    ).strip()


def _tool_hook_manager(tool_ctx: ToolExecutionContext) -> Any | None:
    if tool_ctx.environment_hook_manager is not None:
        return tool_ctx.environment_hook_manager
    run_context = tool_ctx.run_context
    return run_context.hook_manager if run_context is not None else None


def _bind_final_tool_request(
    tc: ToolCallEvent,
    request: FinalExecutableToolRequest,
) -> None:
    request.apply(tc)
    setattr(tc, "_final_tool_request", request)
    if (
        request.exec_policy is not None
        and "command" not in request.arguments
        and getattr(tc, "_command_presentation", None) is None
    ):
        setattr(
            tc,
            "_command_presentation",
            {
                "command": str(request.arguments.get("cmd") or ""),
                "cwd": str(request.exec_policy.command.cwd),
                "started_at_ms": int(time.time() * 1000),
            },
        )
    setattr(tc, "_final_request_digest", request.digest)


def _final_tool_request_digest(tc: ToolCallEvent) -> str:
    return str(getattr(tc, "_final_request_digest", "") or "").strip()


def _bound_final_tool_request(tc: ToolCallEvent) -> FinalExecutableToolRequest | None:
    request = getattr(tc, "_final_tool_request", None)
    return request if isinstance(request, FinalExecutableToolRequest) else None


@dataclass(frozen=True, slots=True)
class FinalToolAuthorization:
    """The one authorization result allowed to cross into execution."""

    request: FinalExecutableToolRequest | None = None
    permission_decision: PermissionDecision | None = None
    error: str = ""
    error_kind: str = "validation_error"


def _permission_decision_denial(decision: PermissionDecision) -> str:
    if not decision.capability_allowed:
        return decision.capability_reason or "Capability boundary denied the request."
    if (
        decision.decision == "deny"
        or decision.permission_level == PermissionLevel.ALWAYS_DENY
    ):
        return decision.matched_rule or "Permission policy denied the request."
    return ""


async def _authorize_final_tool_request(
    tc: ToolCallEvent,
    *,
    tool_registry: ToolRegistry,
    permission_checker: PermissionChecker,
    permission_context: PermissionContext | None,
    tool_ctx: ToolExecutionContext,
    check_scope: bool = True,
) -> FinalToolAuthorization:
    """Validate and authorize the exact arguments that will be executed.

    MCP readiness and Browser page capture resolve before permission review.
    The evaluator receives a detached argument copy; review and execution
    retain the original prepared connection or Browser document.
    """

    invalid_reason = invalid_tool_call_guard_reason(tc, tool_registry)
    if invalid_reason:
        return FinalToolAuthorization(
            error=invalid_reason, error_kind="validation_error"
        )

    tool = _tool_for_call(tc, tool_registry)
    from backend.mcp.registry import MCPToolProxy
    if isinstance(tool, MCPToolProxy):
        try:
            tool = await tool.prepare_for_execution(tool_ctx)
        except (ValueError, ConnectionError) as exc:
            return FinalToolAuthorization(error=str(exc), error_kind="mcp_unavailable")
    policy_identity = tool.policy_identity if tool is not None else tc.name
    tool_revision = str(getattr(tool, "approval_revision", "") or "").strip() if tool is not None else ""
    from backend.agent.tool_environments import execution_context_for_call, execution_environment_identity
    from backend.environments.errors import ExecutorError

    environment_identity = None
    from backend.permissions.grants import permission_context_with_grants

    permission_context = permission_context_with_grants(permission_context or tool_ctx.permission, tool_ctx)
    if isinstance(tool, MCPToolProxy):
        permission_context = replace(permission_context,
            captured_mcp_approval_store=tool_ctx.run_context.mcp_tool_approvals if tool_ctx.run_context is not None else None,
            captured_mcp_permission_profile=(
                tool_ctx.sandbox_policy.resolve(cwd=tool_ctx.workspace_root)
                if tool.environment_id == "local" and tool.permission_scope is None
                and tool_ctx.sandbox_policy is not None else None))
    bound_request = _bound_final_tool_request(tc)
    if bound_request is not None and (
        bound_request.policy_identity != policy_identity
        or (bound_request.tool_revision and bound_request.tool_revision != tool_revision)
    ):
        return FinalToolAuthorization(request=bound_request,
            error="The tool identity changed while this request was pending; submit the action again.",
            error_kind="approval_stale")
    if tool is not None:
        validation_error = validate_tool_input(tool, tc.arguments)
        if validation_error:
            try:
                rejected_request = FinalExecutableToolRequest.freeze(tc, policy_identity=policy_identity)
            except Exception:
                rejected_request = None
            return FinalToolAuthorization(
                request=rejected_request,
                error=validation_error,
                error_kind="validation_error",
            )

    required_reason = missing_required_tool_argument_reason(None, tc, tool_registry, tool=tool)
    if required_reason:
        try:
            rejected_request = FinalExecutableToolRequest.freeze(tc, policy_identity=policy_identity)
        except Exception:
            rejected_request = None
        return FinalToolAuthorization(
            request=rejected_request,
            error=required_reason,
            error_kind="validation_error",
        )
    policy_reason = toolset_policy_guard_reason(tc, tool_registry, tool_ctx)
    if policy_reason:
        try:
            rejected_request = FinalExecutableToolRequest.freeze(tc, policy_identity=policy_identity)
        except Exception:
            rejected_request = None
        return FinalToolAuthorization(
            request=rejected_request,
            error=policy_reason,
            error_kind="tool_unavailable",
        )
    if tool is not None and tool.requires_execution_environment:
        try:
            tool_ctx = execution_context_for_call(tc, tool_ctx, tool)
        except (ValueError, ExecutorError) as error:
            return FinalToolAuthorization(error=str(error), error_kind="environment_selection")
        permission_context = permission_context_with_grants(replace(permission_context,
            environment_scope=tool_ctx.permission.environment_scope), tool_ctx)
        tool_ctx = replace(tool_ctx, permission=permission_context)
        environment_identity = execution_environment_identity(tool_ctx)
    if check_scope:
        scope_reason = subagent_scope_guard_reason(tc, tool_registry, tool_ctx, tool=tool)
        if scope_reason:
            try:
                rejected_request = FinalExecutableToolRequest.freeze(tc, policy_identity=policy_identity)
            except Exception:
                rejected_request = None
            return FinalToolAuthorization(
                request=rejected_request,
                error=scope_reason,
                error_kind="permission_required",
            )

    from backend.tools.browser_control_tool import BrowserControlTool
    from backend.tools.worktree_tools import CreateWorktreeTool
    if isinstance(tool, BrowserControlTool):
        from backend.agent.loop_preflight import await_preflight
        try:
            tool = await await_preflight(tool.prepare_for_execution(tool_ctx, tc.arguments),
                deadline=tool_ctx.deadline_monotonic, cancel_event=tool_ctx.cancel_event,
                run_context=tool_ctx.run_context, llm=tool_ctx.llm)
        except (ValueError, ConnectionError) as exc:
            return FinalToolAuthorization(error=str(exc), error_kind="browser_context_unavailable")

    if isinstance(tool, CreateWorktreeTool):
        import subprocess
        from backend.agent.loop_preflight import PhaseDeadlineExceeded, await_preflight
        from backend.sandbox.runner import SandboxUnavailableError
        try:
            tool = await await_preflight(tool.prepare_for_execution(tool_ctx, tc.arguments),
                deadline=tool_ctx.deadline_monotonic, cancel_event=tool_ctx.cancel_event,
                run_context=tool_ctx.run_context, llm=tool_ctx.llm)
        except PhaseDeadlineExceeded:
            raise
        except (ValueError, OSError, subprocess.TimeoutExpired, SandboxUnavailableError) as exc:
            return FinalToolAuthorization(error=str(exc), error_kind="worktree_context_unavailable")

    try:
        request = FinalExecutableToolRequest.freeze(
            tc,
            policy_identity=policy_identity,
            environment_identity=environment_identity,
            tool_revision=tool_revision,
        )
        if isinstance(tool, (MCPToolProxy, BrowserControlTool, CreateWorktreeTool)):
            request = replace(request, prepared_tool=tool)
    except Exception as exc:
        return FinalToolAuthorization(
            error=f"Tool '{tc.name}' arguments could not be frozen ({type(exc).__name__}).",
            error_kind="security_boundary",
        )

    from backend.tools.command_tool import RunCommandTool
    if isinstance(tool, RunCommandTool):
        # Normalize the existing persisted MiniCode escalation field once at
        # admission; exposed schemas and frozen execution use Source's enum.
        if "with_escalated_permissions" in tc.arguments:
            canonical = dict(tc.arguments)
            old_escalation = canonical.pop("with_escalated_permissions")
            canonical.setdefault("sandbox_permissions", "require_escalated" if old_escalation else "use_default")
            tc.arguments = canonical
            request = FinalExecutableToolRequest.freeze(
                tc,
                policy_identity=policy_identity,
                environment_identity=environment_identity,
                tool_revision=tool_revision,
            )
        if (bound_request is not None and bound_request.exec_policy is not None
                and bound_request.environment_identity == environment_identity and bound_request.matches_arguments(tc.arguments)):
            request = bound_request
        else:
            from backend.async_cleanup import to_thread_cancel_safe
            from backend.permissions.native_execpolicy import NativeExecPolicyError, NativeExecPolicyProcessError
            try:
                native_decision = await to_thread_cancel_safe(
                    tool.capture_exec_policy, request, tool_ctx, permission_context
                )
            except (NativeExecPolicyError, NativeExecPolicyProcessError, ValueError, OSError) as error:
                return FinalToolAuthorization(request=request, error=str(error), error_kind="exec_policy")
            request = request.with_exec_policy(native_decision)
        permission_context = replace(permission_context, captured_exec_policy=request.exec_policy)

    try:
        decision_args = deepcopy(dict(tc.arguments))
        before_decision_args = deepcopy(decision_args)
    except Exception as exc:
        return FinalToolAuthorization(
            request=request,
            error=f"Tool '{tc.name}' arguments could not be detached safely ({type(exc).__name__}).",
            error_kind="security_boundary",
        )
    try:
        decision = evaluate_permission_decision(
            permission_checker,
            tc.name,
            decision_args,
            context=permission_context,
            tool=tool,
        )
    except Exception as exc:
        logger.exception("permission evaluation failed closed for %s", tc.name)
        return FinalToolAuthorization(
            request=request,
            error=(
                f"Tool '{tc.name}' was blocked because its permission policy "
                f"could not be evaluated ({type(exc).__name__})."
            ),
            error_kind="security_boundary",
        )
    try:
        mutated = decision_args != before_decision_args
    except Exception:
        mutated = True
    if mutated:
        return FinalToolAuthorization(
            request=request,
            error=(
                f"Tool '{tc.name}' was blocked because the permission evaluator "
                "mutated the request while evaluating it."
            ),
            error_kind="security_boundary",
        )

    if decision.request_digest != request.digest:
        decision = replace(decision, request_digest=request.digest)
    return FinalToolAuthorization(request=request, permission_decision=decision)


async def _detached_tool_diff(
    tc: ToolCallEvent,
    *,
    workspace_root: Path | str | None,
    tool_ctx: ToolExecutionContext,
) -> dict[str, Any] | None:
    """Build review metadata without mutating the authorized request."""

    try:
        args = deepcopy(dict(tc.arguments or {}))
    except Exception:
        return None
    if tool_ctx.environment_bindings is not None:
        from backend.agent.tool_environments import execution_context_for_call

        tool_ctx = execution_context_for_call(tc, tool_ctx, _tool_for_call(tc, tool_ctx.tool_registry))
    if tool_ctx.turn_environment is not None:
        from backend.workspace.executor_tool_io import generate_executor_tool_diff

        diff = await generate_executor_tool_diff(tc.name, args, tool_ctx)
    else:
        diff = generate_diff(tc.name, args, workspace_root=workspace_root, tool_ctx=tool_ctx)
    if tc.name in {"apply_patch", "run_command", "exec_command"} and diff is not None and "_expected_hashes" in args:
        tc._apply_patch_review_hashes = args["_expected_hashes"]
    return diff


def _execution_arguments_for_tool(
    tc: ToolCallEvent,
    *,
    tool_registry: ToolRegistry,
    tool_ctx: ToolExecutionContext,
) -> dict[str, Any]:
    """Return a mutable execution-only copy of the canonical arguments.

    File mutation tools receive their runtime-owned disk snapshot here.
    Patch snapshots bind to the actual preview; whole-file write snapshots
    retain their read-time state. Neither rewrites the canonical request.
    """

    execution_args = deepcopy(dict(tc.arguments or {}))
    if tc.name in {"write_file", "edit_file", "notebook_edit"}:
        execution_args.pop("expected_hash", None)
        path_argument = "notebook_path" if tc.name == "notebook_edit" else "file_path"
        raw_path = str(tc.arguments.get(path_argument) or "").strip()
        if raw_path:
            if tool_ctx.turn_environment is not None:
                from backend.workspace.executor_service import executor_read_hash

                expected = executor_read_hash(tool_ctx, raw_path)
                if expected is not None:
                    execution_args["expected_hash"] = expected
                return execution_args
            try:
                resolved = _resolve_workspace_path_for_scope(raw_path, tool_ctx)
            except Exception as exc:
                raise _WorkspaceTargetPathError(str(exc)) from exc
            inject_expected_hash(
                execution_args,
                str(resolved),
                read_time_hashes=_read_time_hashes(tool_ctx),
            )
    elif tc.name == "apply_patch":
        execution_args.pop("_expected_hashes", None)
        reviewed_hashes = getattr(tc, "_apply_patch_review_hashes", None)
        if reviewed_hashes is not None:
            execution_args["_expected_hashes"] = deepcopy(reviewed_hashes)
    elif tc.name in {"run_command", "exec_command"}:
        reviewed_hashes = getattr(tc, "_apply_patch_review_hashes", None)
        if (
            reviewed_hashes is not None
            and tool_ctx is not None
            and isinstance(tool_ctx.metadata, dict)
            and tool_ctx.authorization_digest
        ):
            # Pass review hashes via runtime metadata so canonical_tool_request_digest
            # over frozen run_command args stays byte-identical.
            tool_ctx.metadata.setdefault("_intercepted_apply_patch_review_hashes", {})[
                tool_ctx.authorization_digest
            ] = deepcopy(reviewed_hashes)
    return execution_args


def _read_time_hashes(tool_ctx: ToolExecutionContext) -> dict[str, str] | None:
    metadata = (
        tool_ctx.metadata
        if tool_ctx is not None and isinstance(tool_ctx.metadata, dict)
        else {}
    )
    hashes = metadata.get("_read_file_hashes")
    return hashes if isinstance(hashes, dict) else None


_EXACT_TURN_DIFF_TOOLS = frozenset({"write_file", "edit_file", "apply_patch", "notebook_edit"})


def _invalidate_workspace_views_after_mutation(
    tc: ToolCallEvent,
    *,
    tool_registry: ToolRegistry,
) -> None:
    """Refresh read caches for tools that can mutate arbitrary workspace files.

    The turn diff records committed editing-tool deltas. Other mutations have
    no exact delta to add; they do not erase those existing editing receipts.
    """

    if tc.name in _EXACT_TURN_DIFF_TOOLS:
        return
    if _tool_side_effect_kind(tc.name, tool_registry, tc.arguments, tool=_tool_for_call(tc, tool_registry)) not in {
        "workspace",
        "external",
        "destructive",
    }:
        return

    # File tools invalidate their known paths themselves.  Every other tool
    # that declares workspace mutation may touch arbitrary files (command,
    # worktree, extension, or a future workspace tool), so keep the shared
    # read/list/fuzzy views conservative at the runtime boundary too.  Do this
    # even for an error result: a command can partially mutate before failing.
    tool = _tool_for_call(tc, tool_registry)
    if bool(getattr(tool, "mutates_workspace", False)):
        from backend.tools.file_tools_common import invalidate_workspace_file_caches

        invalidate_workspace_file_caches(
            file_tree_changed=True,
            clear_file_state=True,
        )


def _artifact_store_from_tool_context(
    tool_ctx: ToolExecutionContext | None,
) -> Any | None:
    if tool_ctx is None:
        return None
    artifact_store = getattr(tool_ctx, "artifact_store", None)
    if artifact_store is not None:
        return artifact_store
    metadata = tool_ctx.metadata if isinstance(tool_ctx.metadata, dict) else {}
    return metadata.get("artifact_store")


def _force_artifact_for_oversized_tool_result(
    tc: ToolCallEvent,
    result: ToolResult,
    tool_ctx: ToolExecutionContext | None,
    *,
    inline_limit: int | None = None,
) -> ToolResult:
    """Persist very large raw tool output and keep only stable metadata inline."""
    from backend.tools.base import (
        tool_result_exceeds_inline_limit,
        truncate_tool_result,
    )

    content = result.content or ""
    if (
        result.artifact_id
        or tc.name in SKIP_FORCED_ARTIFACT_TOOL_NAMES
        or inline_limit is None
    ):
        return result
    if not tool_result_exceeds_inline_limit(content, inline_limit):
        return result

    artifact_store = _artifact_store_from_tool_context(tool_ctx)
    content_hash = hashlib.sha256(content.encode("utf-8", errors="replace")).hexdigest()
    original_bytes = len(content.encode("utf-8", errors="replace"))
    line_count = len(content.splitlines())
    artifact_id = ""
    publication_error = ""
    if artifact_store is not None:
        try:
            artifact_id = artifact_store.save(
                content=content,
                source=f"{tc.name}({tc.id})",
                type="tool_result",
                conversation_id=str(getattr(tool_ctx, "conversation_id", "") or ""),
                workspace_root=artifact_owner_workspace_root(tool_ctx),
            )
        except (OSError, ValueError) as exc:
            publication_error = f"Artifact publication failed ({type(exc).__name__}: {exc})."
            logger.warning(
                "large tool result artifact save failed tool=%s call_id=%s error=%r",
                tc.name, tc.id, exc,
            )

    if not artifact_id:
        from backend.agent.tool_result_persistence import persist_tool_result

        persisted = persist_tool_result(
            content, tc.id, tc.name, force=True,
            conversation_id=str(getattr(tool_ctx, "conversation_id", "") or ""),
            workspace_root=artifact_owner_workspace_root(tool_ctx),
        )
        retention = (
            "Full output retained in the owner-scoped tool result file."
            if persisted is not None
            else "Full output could not be retained; only the bounded preview is available."
        )
        return replace(
            result,
            content=persisted.preview if persisted is not None else content,
            limitation=" ".join(part for part in (result.limitation, publication_error, retention) if part),
        )

    summary = "\n".join(
        [
            "Large tool result stored as artifact.",
            f"tool: {tc.name}",
            f"artifact_id: {artifact_id}",
            f"original_bytes: {original_bytes}",
            f"line_count: {line_count}",
            f"content_hash: sha256:{content_hash}",
            f"Call read_artifact with artifact_id='{artifact_id}' (offset/limit accepted) for the full output.",
        ]
    )
    artifact_preview = result.artifact_preview
    if result.content_preview_is_ui_only:
        from backend.tools.untrusted import defang_untrusted_close_marker, wrap_untrusted_content

        # The monitor producer owns these projections. Keep command controls
        # beside the artifact pointer and budget its actual stdout once.
        header = str(result.runtime_metadata.get("_command_context_header") or "")
        if header:
            summary = f"{header}\n{summary}"
        output = str(result.runtime_metadata.get("stdout_preview") or "")
        artifact_preview = wrap_untrusted_content(
            truncate_tool_result(defang_untrusted_close_marker(output), inline_limit), "monitor",
        )
    elif artifact_preview is None:
        from backend.tools.untrusted import unwrap_host_untrusted_content, wrap_untrusted_content

        wrapped_source, inner_body = unwrap_host_untrusted_content(content)
        if wrapped_source is not None:
            artifact_preview = wrap_untrusted_content(truncate_tool_result(inner_body), wrapped_source)
        else:
            artifact_preview = truncate_tool_result(content)
    return replace(
        result,
        content=summary,
        artifact_id=artifact_id,
        artifact_preview=artifact_preview,
        display_summary=result.display_summary
        or f"Stored large result from {tc.name} as artifact",
        limitation=result.limitation or "large result stored as artifact",
    )


def _metadata_bool(metadata: dict[str, Any], key: str) -> bool:
    value = metadata.get(key)
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on"}
    return bool(value)


def _metadata_string_list(metadata: dict[str, Any], key: str) -> list[str]:
    value = metadata.get(key)
    if isinstance(value, str):
        text = value.strip()
        return [text] if text else []
    if not isinstance(value, list):
        return []
    result: list[str] = []
    for item in value:
        text = str(item or "").strip()
        if text and text not in result:
            result.append(text)
    return result


def _watch_cleanup_receipt_settlement(
    task: asyncio.Task[Any],
    tool_ctx: ToolExecutionContext,
    tool_call_id: str,
) -> None:
    """Settle a call only after its wrapper and registered child have finished."""

    def settled(completed: asyncio.Task[Any]) -> None:
        tool_ctx.pending_cleanup_tasks.discard(completed)
        if not task.done():
            return
        child = tool_ctx.cleanup_tasks_by_call.get(tool_call_id)
        if child is not None and not child.done():
            child.add_done_callback(settled)
            return
        tool_ctx.cleanup_tasks_by_call.pop(tool_call_id, None)
        receipt = tool_ctx.cleanup_receipts.get(tool_call_id)
        if not isinstance(receipt, dict) or not receipt.get("pending"):
            return
        resource_cleanup = receipt.get("resource_cleanup")
        if resource_cleanup and resource_cleanup.get("pending"):
            return
        receipt["pending"] = 0
        receipt["completed"] = True
        receipt["cleanup_completed_after_deadline"] = True

    task.add_done_callback(settled)


def _store_tool_cleanup_evidence(
    tool_ctx: ToolExecutionContext,
    tool_call_id: str,
    evidence: dict[str, Any],
) -> dict[str, Any]:
    existing = tool_ctx.cleanup_receipts.get(tool_call_id)
    if not isinstance(existing, dict) or not existing:
        tool_ctx.cleanup_receipts[tool_call_id] = evidence
        return evidence

    deadline_exceeded = bool(existing.get("timed_out") and existing.get("pending"))
    batch_reason = str(existing.get("batch_reason") or existing.get("reason") or "")
    existing.update(evidence)
    if batch_reason and batch_reason != str(existing.get("reason") or ""):
        existing["batch_reason"] = batch_reason
    if deadline_exceeded:
        existing["timed_out"] = True
        if not existing.get("pending"):
            existing["cleanup_completed_after_deadline"] = True
    return existing


def _tool_call_is_read_only(tc: ToolCallEvent, tool_registry: ToolRegistry, *, tool=None) -> bool:
    tool = tool if tool is not None else _tool_for_call(tc, tool_registry)
    if tool is not None:
        try:
            return bool(tool.is_read_only(tc.arguments))
        except Exception:
            return bool(getattr(tool, "read_only", False))
    return not _tool_mutates(tc.name, tool_registry, tc.arguments, tool=_tool_for_call(tc, tool_registry))


def _tool_call_supports_parallel(tc: ToolCallEvent, tool_registry: ToolRegistry, *, tool=None) -> bool:
    """Return whether this invocation acquires the shared parallel gate lease.

    Mirrors ``codex-rs/core/src/tools/parallel.rs:291-307`` where parallel
    dispatch is governed by ``supports_parallel_tool_calls`` rather than
    read-only side-effect classification.
    """
    tool = tool if tool is not None else _tool_for_call(tc, tool_registry)
    if tool is not None:
        try:
            return bool(tool.is_concurrency_safe(tc.arguments))
        except Exception:
            logger.warning(
                "Tool parallel classification failed; executing exclusively: %s",
                tc.name,
                exc_info=True,
            )
            return False
    return False


def _resolve_workspace_path_for_scope(
    raw_path: str, tool_ctx: ToolExecutionContext
) -> Path:
    if tool_ctx.permission.environment_scope is not None:
        return tool_ctx.permission.environment_scope.resolve_path(raw_path)
    from backend.tools.path_resolution import _is_bypass_mode, _resolve_path

    # Guard extraction and mutation tools must agree on bypass semantics:
    # explicit bypass may leave the workspace, while current plan files remain
    # writable without pretending they are inside an arbitrary root.
    return _resolve_path(
        raw_path,
        tool_ctx,
        allow_workspace_escape=_is_bypass_mode(tool_ctx),
        allow_current_plan_file=True,
    ).resolve()


def _apply_patch_target_paths(patch_text: str) -> list[str] | None:
    try:
        from backend.tools.apply_patch_parser import patch_target_paths

        return patch_target_paths(patch_text)
    except Exception:
        return None


def _workspace_write_targets(tc: ToolCallEvent) -> list[str] | None:
    if tc.name in {"write_file", "edit_file", "notebook_edit"}:
        path_argument = "notebook_path" if tc.name == "notebook_edit" else "file_path"
        raw = tc.arguments.get(path_argument)
        text = str(raw or "").strip()
        return [text] if text else []
    if tc.name == "apply_patch":
        patch = tc.arguments.get("patch")
        if not isinstance(patch, str):
            return []
        return _apply_patch_target_paths(patch)
    return None


def _path_is_within_any_scope(path: Path, scopes: list[Path]) -> bool:
    for scope in scopes:
        if path == scope:
            return True
        try:
            path.relative_to(scope)
            return True
        except ValueError:
            continue
    return False


def subagent_scope_guard_reason(
    tc: ToolCallEvent,
    tool_registry: ToolRegistry,
    tool_ctx: ToolExecutionContext,
    *, tool=None,
) -> str:
    tool = tool if tool is not None else _tool_for_call(tc, tool_registry)
    metadata = tool_ctx.metadata if isinstance(tool_ctx.metadata, dict) else {}
    read_only = _metadata_bool(metadata, "read_only")
    write_scope = _metadata_string_list(metadata, "write_scope")
    if not read_only and not write_scope:
        return ""
    if tool_ctx.environment_bindings is not None:
        from backend.agent.tool_environments import execution_context_for_call
        from backend.environments.errors import ExecutorError

        try:
            tool_ctx = execution_context_for_call(tc, tool_ctx, tool)
        except (ValueError, ExecutorError) as error:
            return str(error)

    if read_only and not _tool_call_is_read_only(tc, tool_registry, tool=tool):
        return (
            f"Blocked tool '{tc.name}' because this subagent is marked read_only. "
            "Return findings without modifying files, running mutating commands, or changing external state."
        )

    if not write_scope:
        return ""

    may_mutate_workspace = bool(getattr(tool, "mutates_workspace", False))
    if not may_mutate_workspace or _tool_call_is_read_only(tc, tool_registry, tool=tool):
        return ""

    raw_targets = _workspace_write_targets(tc)
    if raw_targets is None:
        return (
            f"Blocked tool '{tc.name}' because this subagent has write_scope={write_scope} "
            "but the tool may mutate the workspace and its target paths cannot be proven to stay in scope."
        )
    if not raw_targets:
        return (
            f"Blocked tool '{tc.name}' because this subagent has write_scope={write_scope} "
            "but the target path could not be determined."
        )

    try:
        resolved_scopes = [
            _resolve_workspace_path_for_scope(scope, tool_ctx) for scope in write_scope
        ]
        resolved_targets = [
            _resolve_workspace_path_for_scope(target, tool_ctx)
            for target in raw_targets
        ]
    except Exception as exc:
        return f"Blocked tool '{tc.name}' because write_scope path validation failed: {exc}"

    outside = [
        str(target)
        for target in resolved_targets
        if not _path_is_within_any_scope(target, resolved_scopes)
    ]
    if outside:
        return (
            f"Blocked tool '{tc.name}' because it writes outside this subagent's write_scope. "
            f"Allowed scope(s): {', '.join(write_scope)}. Outside target(s): {', '.join(outside)}."
        )
    return ""


def stale_subagent_context_guard_reason(tool_ctx: ToolExecutionContext | None) -> str:
    """Reject tool work emitted by an obsolete child incarnation."""
    metadata = getattr(tool_ctx, "metadata", None) if tool_ctx is not None else None
    if not isinstance(metadata, dict):
        return ""
    role = str(metadata.get("agent_role") or "")
    mode = str(metadata.get("agent_mode") or "")
    if not role.startswith("subagent:") and mode != "subagent":
        return ""
    run_context = getattr(tool_ctx, "run_context", None)
    runtime = run_context.agent_runtime if run_context is not None else None
    accepts = getattr(runtime, "accepts_subagent_incarnation", None)
    if not callable(accepts):
        return (
            "Subagent runtime identity is unavailable; refusing an unfenced tool call."
        )
    from backend.agent.agent_identity import coordination_agent_id

    subagent_id = coordination_agent_id(metadata) or str(getattr(tool_ctx, "task_id", "") or "").strip()
    source = tool_ctx.source_for_call(tool_ctx.tool_call_id)
    if source.kind == "code_mode" and run_context.code_store is not None:
        cell = run_context.code_store.live_tool_calls().get(tool_ctx.tool_call_id)
        if (cell is not None and cell.parent.run_context is run_context
                and cell.id == source.cell_id and cell.parent.tool_call_id == source.parent_call_id
                and not cell.cancel.is_set()):
            session = runtime.subagent_session(subagent_id)
            if session is not None and not session.closed and session.code_store is run_context.code_store:
                # The resident cell owns its original advertised step after
                # yielding, including calls first emitted after that turn ends.
                return ""
    try:
        mailbox_epoch = int(metadata.get("mailbox_epoch"))
    except (TypeError, ValueError):
        mailbox_epoch = None
    if not subagent_id or not accepts(
        subagent_id,
        agent_path=str(metadata.get("agent_path") or ""),
        mailbox_epoch=mailbox_epoch,
        require_running=True,
    ):
        return f"Subagent {subagent_id or '<unknown>'} is no longer the current running incarnation."
    return ""


def normalize_tool_call_event(
    tc: ToolCallEvent, *, fallback_id: str = ""
) -> ToolCallEvent:
    args = dict(tc.arguments) if isinstance(tc.arguments, dict) else tc.arguments
    return replace(
        tc,
        id=str(tc.id or "").strip() or fallback_id,
        name=str(tc.name or "").strip(),
        arguments=args,
    )


def missing_required_tool_argument_names(
    tc: ToolCallEvent, tool_registry: ToolRegistry
) -> list[str]:
    # Compute on a local copy; do NOT mutate the caller's tc. This is a query
    # helper called from history-safety / stream-tracking paths on tc objects that are
    # also written to history. Reassigning tc.arguments here was a hidden source
    # of request-signature drift (args rewritten after collection).
    args = dict(tc.arguments) if isinstance(tc.arguments, dict) else {}
    tool = _tool_for_call(tc, tool_registry)
    if tool is None:
        return []
    try:
        schema = tool.get_schema()
    except Exception:
        return []
    required_fields = schema.parameters.get("required", []) if schema else []
    return [
        str(field)
        for field in required_fields
        if isinstance(field, str) and not argument_has_value(args, field)
    ]


def missing_required_tool_argument_reason(
    state: AgentState | None,
    tc: ToolCallEvent,
    tool_registry: ToolRegistry,
    *, tool=None,
) -> str:
    del state
    if tc.name == "task" and task_parallel_tasks_have_value(tc.arguments):
        return ""
    spec = tool_spec_from_instance(tool, name=tc.name) if tool is not None else tool_spec_for(tc.name, tool_registry)
    missing = [
        name
        for name in spec.required_args
        if not argument_has_value(tc.arguments or {}, name)
    ]
    if not missing:
        return ""
    received_keys = list(tc.arguments.keys()) if isinstance(tc.arguments, Mapping) else []
    return (
        f"Invalid tool call for '{tc.name}': missing required argument(s): {missing}. "
        f"Received keys: {received_keys}."
    )


def _dedupe_tool_call_ids(tool_calls: list[ToolCallEvent]) -> list[ToolCallEvent]:
    """Force every tool_call id in a batch to be non-empty and unique.

    OpenAI-compatible providers require each assistant ``tool_calls`` entry to
    have exactly one matching ``tool`` reply, keyed by id. Streamed providers
    (DeepSeek-style) can emit blank or repeated ids across a batch; a collision
    makes two tool results share one id, so the next request is rejected for a
    missing/duplicate reply. We suffix repeats with ``:dup{n}`` so history and
    tool results stay in lockstep. Idempotent: an already-unique batch is
    returned unchanged (suffix only applies on a real collision), so running
    this again on the same batch is a no-op.
    """
    seen: set[str] = set()
    result: list[ToolCallEvent] = []
    for index, tc in enumerate(tool_calls, 1):
        call_id = str(tc.id or "").strip() or f"tool_{index}"
        if call_id in seen:
            suffix = 2
            while f"{call_id}:dup{suffix}" in seen:
                suffix += 1
            call_id = f"{call_id}:dup{suffix}"
        seen.add(call_id)
        duplicate = tc.id != call_id and bool(str(tc.id or "").strip())
        result.append(
            tc if tc.id == call_id else replace(tc, id=call_id, duplicate_id=duplicate)
        )
    return result


def prepare_tool_call_sequence(
    state: AgentState,
    tool_calls: list[ToolCallEvent],
    tool_registry: ToolRegistry,
    tool_ctx: ToolExecutionContext | None = None,
) -> list[ToolCallEvent]:
    """Normalize a model tool-call batch once for history and execution."""
    del state, tool_ctx
    prepared: list[ToolCallEvent] = []
    for index, raw_tc in enumerate(tool_calls, 1):
        normalized = normalize_tool_call_event(raw_tc, fallback_id=f"tool_{index}")
        tool = tool_registry.get_tool(normalized.name)
        prepare = getattr(tool, "prepare_arguments", None) if tool is not None else None
        if callable(prepare) and isinstance(normalized.arguments, dict):
            try:
                prepared_args = prepare(dict(normalized.arguments))
                if inspect.isawaitable(prepared_args):
                    raise TypeError("tool argument preparation must be synchronous")
                if not isinstance(prepared_args, dict):
                    raise TypeError("tool argument preparation must return an object")
                normalized = replace(normalized, arguments=prepared_args)
            except Exception as exc:
                normalized = replace(
                    normalized,
                    prepare_arguments_error=str(exc),
                )
        prepared.append(normalized)
    # Provider call ids must be non-empty and unique before history commit and
    # execution. Argument preparation runs before the registry
    # validates the resulting object; ordinary tools remain model-authored.
    deduped = _dedupe_tool_call_ids(prepared)
    return deduped


def invalid_tool_call_guard_reason(
    tc: ToolCallEvent, tool_registry: ToolRegistry
) -> str:
    name = str(tc.name or "").strip()
    if not name:
        return (
            "Invalid tool call from model: missing tool name. "
            "Re-read the available tool schemas and retry with a valid tool name and required arguments."
        )
    if not isinstance(tc.arguments, dict):
        return (
            f"Invalid tool call for '{name}': arguments must be a JSON object. "
            "Retry with arguments that match the tool schema."
        )
    if tc.arguments_repaired:
        return (
            f"Tool '{name}' had malformed provider JSON and was not executed. "
            "Send the same intended call again with a complete JSON object."
        )
    prepare_error = str(tc.prepare_arguments_error or "").strip()
    if prepare_error:
        return (
            f"Tool '{name}' arguments could not be prepared: {prepare_error}. "
            "Retry with arguments accepted by the tool."
        )
    if tc.duplicate_id and _tool_mutates(name, tool_registry, tc.arguments):
        return (
            f"Duplicate tool-call id for side-effectful tool '{name}' was not executed. "
            "Issue one new call with a unique id if the action is still needed."
        )
    if tool_registry.get_tool(name) is None:
        available_names = tool_registry.list_tools()
        suggestions = difflib.get_close_matches(name, available_names, n=5, cutoff=0.25)
        available = ", ".join(suggestions) or ", ".join(available_names[:5]) or "none"
        return (
            f"Tool '{name}' does not exist. Closest available tools: {available}. "
            "Choose an appropriate tool or answer without tools."
        )
    return ""


def toolset_policy_guard_reason(
    tc: ToolCallEvent,
    tool_registry: ToolRegistry,
    tool_ctx: ToolExecutionContext | None,
) -> str:
    """Enforce registered tool eligibility before executing a call.

    Model exposure controls schemas and discovery, not dispatch. Nested code
    calls carry an additional availability filter for their captured catalog;
    both routes retain the same capability restrictions before hooks and
    approvals.
    """

    metadata = getattr(tool_ctx, "metadata", None)
    if not isinstance(metadata, dict):
        metadata = {}
    try:
        from backend.tools.toolsets import (
            ACTIVE_TOOLSET_POLICY_METADATA_KEY,
            SOURCE_V1_COORDINATION_TOOLS,
            SOURCE_V2_COORDINATION_TOOLS,
            SOURCE_MESSAGE_BOARD_TOOLS,
            ToolsetPolicy,
        )
        from backend.tools.tool_search import _toolset_policy_for_context

        policy = metadata.get(ACTIVE_TOOLSET_POLICY_METADATA_KEY)
        if policy is None:
            policy = _toolset_policy_for_context(
                getattr(tool_ctx, "permission", None),
                metadata,
            )
        if not isinstance(policy, ToolsetPolicy):
            return (
                f"Tool '{tc.name}' was blocked because the active execution "
                "capability policy is invalid."
            )
        if tc.name in {"end_realtime_voice_call", "capture_screen_context", "transfer_voice_call"}:
            from backend.tools.realtime_tools import active_realtime_service
            service = active_realtime_service(tool_ctx)
            if service is None or policy.realtime_service is not service:
                return f"{tc.name} is unavailable outside the original task's active voice chat."
        options = policy.coordination_options
        if (options is not None and tc.name in SOURCE_V2_COORDINATION_TOOLS | SOURCE_MESSAGE_BOARD_TOOLS
                and tc.native_name and tc.native_namespace != (options["tool_namespace"] or "functions")):
            return f"Tool '{tc.name}' is unavailable in namespace '{tc.native_namespace or 'functions'}'."
        if tc.name in SOURCE_V1_COORDINATION_TOOLS and tc.native_name and tc.native_namespace != "multi_agent_v1":
            return f"Tool '{tc.name}' is unavailable in namespace '{tc.native_namespace or 'functions'}'."
        spec = policy.project_tool_spec(tool_registry.get_tool_spec(tc.name))
        if not policy.code_mode_enabled and spec.name in {"tool_exec", "tool_wait"}:
            return f"{spec.name} is unavailable for a model using direct tool mode."
        if policy.is_execution_available(spec):
            return ""
        return f"Tool '{tc.name}' is unavailable under the active execution capability policy."
    except Exception as exc:
        # A policy/spec parsing failure is a security boundary failure.  Do not
        # fall through to execution when the runtime cannot prove eligibility.
        logger.warning(
            "toolset policy evaluation failed closed for %s: %s", tc.name, exc
        )
        return f"Tool '{tc.name}' was blocked because its execution capability policy could not be verified."


async def snapshot_before_write(
    tc: ToolCallEvent,
    tool_ctx: ToolExecutionContext,
    tool_registry: ToolRegistry,
) -> str | None:
    if not _tool_requires_checkpoint(tc.name, tool_registry):
        return None
    manager = getattr(tool_ctx, "checkpoint_manager", None)
    if manager is None:
        # Lower-level harness callers may provide a ToolExecutionContext
        # directly (for example SDK/eval composition) instead of passing
        # through loop_bootstrap. Establish the same turn-owned checkpoint
        # manager at this boundary so the write invariant remains true without
        # introducing another execution path.
        from backend.checkpoint.manager import CheckpointManager

        manager = CheckpointManager()
        tool_ctx.checkpoint_manager = manager
    try:
        record = await manager.snapshot(
            tool_name=tc.name,
            args=tc.arguments,
            workspace_root=tool_ctx.workspace_root,
            conversation_id=tool_ctx.conversation_id,
            session_id=tool_ctx.session_id,
            tool_call_id=tc.id,
            execution_context=tool_ctx,
        )
    except Exception as exc:
        logger.warning("checkpoint snapshot failed: %s", exc)
        return (
            f"Tool '{tc.name}' was not executed because its recovery checkpoint "
            f"could not be created ({type(exc).__name__})."
        )
    if record is None:
        return (
            f"Tool '{tc.name}' was not executed because MiniCode could not create "
            "a recovery checkpoint for its target path."
        )
    emit = getattr(tool_ctx, "emit_event", None)
    if emit:
        try:
            await emit("checkpoint.created", record.to_public_dict())
        except Exception as exc:
            logger.debug("checkpoint emit failed: %s", exc)
    return None


async def run_tool(
    tc: ToolCallEvent,
    tool_registry: ToolRegistry,
    tool_ctx: ToolExecutionContext,
) -> ToolResult:
    if tool_ctx.tool_call_id != tc.id:
        tool_ctx = replace(
            tool_ctx,
            tool_call_id=tc.id,
            metadata=dict(tool_ctx.metadata),
        )
    tool_ctx.tool_registry = tool_registry
    initial_permission = tool_ctx.permission

    stale_reason = stale_subagent_context_guard_reason(tool_ctx)
    if stale_reason:
        return ToolResult(
            content=stale_reason,
            is_error=True,
            status="blocked",
            display_summary="Stale subagent tool call rejected",
        )

    # Validate required arguments before invoking the tool so empty strings and
    # empty containers are handled consistently with the provider schema.
    missing = missing_required_tool_argument_names(tc, tool_registry)
    if missing:
        reason = missing_required_tool_argument_reason(None, tc, tool_registry)
        received = list(tc.arguments.keys())
        return ToolResult(
            content=reason
            or (
                f"Tool '{tc.name}' is missing required argument(s): {missing}. "
                f"Received keys: {received}. Re-read the tool schema and retry with all required fields."
            ),
            is_error=True,
        )

    policy_reason = toolset_policy_guard_reason(tc, tool_registry, tool_ctx)
    if policy_reason:
        return _rejection_result(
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
        )

    if getattr(tc, "_pre_tool_hook_applied", False):
        delattr(tc, "_pre_tool_hook_applied")
    else:
        pre_result = await _apply_pre_tool_hook(tc, tool_ctx)
        if hasattr(tc, "_pre_tool_hook_applied"):
            delattr(tc, "_pre_tool_hook_applied")
        if pre_result is not None:
            return pre_result
    hook_mgr = tc.__dict__.pop("_captured_pre_tool_hook_manager", _tool_hook_manager(tool_ctx))

    gate = tool_ctx.run_context.tool_execution_gate if tool_ctx.run_context is not None else None
    tool = _tool_for_call(tc, tool_registry)
    if gate is not None and (tool is None or not tool.orchestrates_tools):
        async with gate.hold(parallel=_tool_call_supports_parallel(tc, tool_registry, tool=tool)):
            return await _run_authorized_tool(tc, tool_registry, tool_ctx, initial_permission, hook_mgr)
    return await _run_authorized_tool(tc, tool_registry, tool_ctx, initial_permission, hook_mgr)


async def _run_authorized_tool(
    tc: ToolCallEvent, tool_registry: ToolRegistry, tool_ctx: ToolExecutionContext,
    initial_permission: PermissionContext, hook_mgr: Any,
) -> ToolResult:
    snapshot_error = await snapshot_before_write(tc, tool_ctx, tool_registry)
    if snapshot_error:
        return ToolResult(
            content=snapshot_error,
            is_error=True,
            status="blocked",
            error_kind="checkpoint",
            user_summary="无法建立写入恢复点，操作未执行。",
            projection="error",
            model_observation=(
                "The write tool was not executed because MiniCode could not create "
                "its recovery checkpoint."
            ),
        )
    changed_file = await changed_file_event_payload(tc, tool_ctx, tool_registry)
    # Principle: a side effect without a recovery boundary must be visible
    # evidence, never a silent skip.  Tools like run_command and the worktree
    # family mutate the workspace through paths no file checkpoint can
    # capture; their results must say so.
    checkpoint_limitation = ""
    if not snapshot_error:
        mutating_tool = _tool_for_call(tc, tool_registry)
        if (
            mutating_tool is not None
            and bool(getattr(mutating_tool, "mutates_workspace", False))
            and not _tool_requires_checkpoint(tc.name, tool_registry)
            and getattr(tool_ctx, "checkpoint_manager", None) is not None
        ):
            checkpoint_limitation = (
                f"No content-level restore point was created for '{tc.name}': "
                "its affected workspace paths are not capturable by a file checkpoint."
            )
    tm = tool_ctx.task_manager
    artifact_store = getattr(tool_ctx, "artifact_store", None)
    owner_token = None
    if artifact_store is not None and hasattr(artifact_store, "bind_owner"):
        owner_token = artifact_store.bind_owner(
            tool_ctx.conversation_id
            or str(tool_ctx.metadata.get("conversation_id") or ""),
            artifact_owner_workspace_root(tool_ctx),
        )
    try:
        # The frozen request on ``tc`` is the audit/provenance object.  Tool
        # adapters are allowed to coerce input and inject private execution
        # state (expected hashes, cursor handles, etc.), but those mutations
        # must never rewrite the request that was authorized or journaled.
        try:
            execution_args = _execution_arguments_for_tool(
                tc,
                tool_registry=tool_registry,
                tool_ctx=tool_ctx,
            )
        except Exception as exc:
            return ToolResult(
                content=(
                    f"Tool '{tc.name}' was blocked because its arguments could "
                    f"not be detached safely ({type(exc).__name__})."
                ),
                is_error=True,
                status="blocked",
                error_kind="security_boundary",
            )
        bound_req = _bound_final_tool_request(tc)
        if tm:
            try:
                managed = tm.create(
                    kind="tool_run",
                    awaitable=tool_registry.execute(
                        tc.name, execution_args, context=tool_ctx,
                        expected_policy_identity=bound_req.policy_identity if bound_req is not None else "",
                        expected_tool_revision=bound_req.tool_revision if bound_req is not None else "",
                        prepared_tool=bound_req.prepared_tool if bound_req is not None else None,
                    ),
                )
                # This caller owns the execution, unlike independent manager
                # observers. Propagate cancellation to the actual managed task
                # and retain this wrapper until its concrete cleanup settles.
                result = await managed.task
            except FatalToolError:
                raise
            except Exception as exc:
                result = _execution_exception_result(
                    exc, label="Managed tool execution"
                )
        else:
            result = await tool_registry.execute(
                tc.name, execution_args, context=tool_ctx,
                expected_policy_identity=bound_req.policy_identity if bound_req is not None else "",
                expected_tool_revision=bound_req.tool_revision if bound_req is not None else "",
                prepared_tool=bound_req.prepared_tool if bound_req is not None else None,
            )
    finally:
        if owner_token is not None:
            artifact_store.reset_owner(owner_token)

    if tool_ctx.permission != initial_permission:
        committer = tool_ctx.permission_context_committer
        if not callable(committer):
            return ToolResult(
                content=(
                    f"Tool '{tc.name}' changed the permission mode without a "
                    "turn-owned permission committer."
                ),
                is_error=True,
                status="blocked",
                error_kind="permission_transition",
            )
        try:
            committed_permission, committed_policy = committer(tool_ctx.permission)
        except Exception as exc:
            return ToolResult(
                content=(
                    f"Tool '{tc.name}' could not commit its permission transition: "
                    f"{exc}"
                ),
                is_error=True,
                status="blocked",
                error_kind="permission_transition",
            )
        tool_ctx.permission = committed_permission
        tool_ctx.sandbox_policy = committed_policy
        tool_ctx.allow_network = bool(committed_policy.allow_network)

    if checkpoint_limitation and not result.limitation:
        result = replace(result, limitation=checkpoint_limitation)

    if not result.request_digest:
        result = replace(
            result,
            request_digest=_final_tool_request_digest(tc)
            or canonical_tool_request_digest(tc.name, tc.arguments or {}),
        )

    result = await _apply_extension_post_tool_hook(tc, result, tool_ctx)

    terminal_hook = result.runtime_metadata.get("terminal_hook")
    hook_name, hook_input = _tool_hook_request(tc)
    hook_tool_cwd = _tool_hook_cwd(tc, tool_ctx)
    hook_call_id = tc.id
    hook_output = result.runtime_metadata.get("hook_output", result.content or "")
    hook_ready = tc.name != "tool_wait" and tc.native_type != "tool_search_call"
    hook_success = not result.is_error
    if terminal_hook is not None and hook_ready:
        hook_ready = terminal_hook["ready"]
        if hook_ready:
            hook_name = terminal_hook["tool_name"]
            hook_input = terminal_hook["tool_input"]
            hook_tool_cwd = terminal_hook.get("tool_cwd")
            hook_call_id = terminal_hook["tool_use_id"]
            hook_output = terminal_hook["output"]
            hook_success = True
    elif tc.name in {"run_command", "exec_command"}:
        if result.runtime_metadata.get("intercepted_apply_patch"):
            hook_success = not result.is_error
        else:
            hook_success = result.runtime_metadata.get("command_completed", False)
    if hook_mgr and hook_ready and hook_success:
        try:
            post_kwargs: dict[str, Any] = {
                "tool_call_id": hook_call_id,
                "session_id": tool_ctx.session_id,
                "permission_mode": tool_ctx.permission.mode,
            }
            if hook_tool_cwd is not None:
                post_kwargs["tool_cwd"] = hook_tool_cwd
            post = await hook_mgr.run_post_tool(
                hook_name,
                hook_input,
                hook_output,
                **post_kwargs,
            )
            _record_hook_additional_contexts(post, tool_ctx)
            await _emit_hook_system_message(tool_ctx, post, event_name="PostToolUse")
            if post.blocked or post.has_feedback:
                result = replace(result, post_tool_use_output=PostToolUseOutput(
                    feedback=post.feedback if post.feedback is not None else "PostToolUse hook blocked the tool result",
                    should_block=post.blocked,
                ))
        except Exception as exc:
            logger.warning("post_tool hook failed: %s", exc)
    elif hook_mgr and hook_ready and not hook_success:
        try:
            fail_kwargs: dict[str, Any] = {
                "tool_call_id": hook_call_id,
                "session_id": tool_ctx.session_id,
                "permission_mode": tool_ctx.permission.mode,
            }
            if hook_tool_cwd is not None:
                fail_kwargs["tool_cwd"] = hook_tool_cwd
            post = await hook_mgr.run_post_tool_failure(
                hook_name,
                hook_input,
                hook_output,
                **fail_kwargs,
            )
            _record_hook_additional_contexts(post, tool_ctx)
            await _emit_hook_system_message(tool_ctx, post, event_name="PostToolUseFailure")
        except Exception as exc:
            logger.warning("post_tool_failure hook failed: %s", exc)

    if changed_file and not result.is_error:
        emit = getattr(tool_ctx, "emit_event", None)
        if emit:
            try:
                await emit("file.changed", dict(changed_file))
            except Exception as exc:
                logger.debug("file change emit failed: %s", exc)
        if hook_mgr:
            try:
                await hook_mgr.run_file_changed(
                    str(changed_file.get("path") or ""),
                    event=str(changed_file.get("event") or "modified"),
                    tool_name=tc.name,
                    tool_call_id=tc.id,
                )
            except Exception as exc:
                logger.warning("file_changed hook failed: %s", exc)

    return result



def _record_hook_additional_contexts(
    hook_result: HookResult, tool_ctx: ToolExecutionContext
) -> None:
    tool_ctx.run_context.context_builder.append_hook_contexts(hook_result.additional_contexts)


async def _emit_hook_system_message(
    tool_ctx: ToolExecutionContext,
    hook_result: Any,
    *,
    event_name: str = "",
) -> None:
    emit = getattr(tool_ctx, "emit_event", None)
    if not callable(emit):
        return
    message = str(getattr(hook_result, "system_message", "") or "").strip()
    if message:
        try:
            await emit("system_notice", {"content": message})
        except Exception as exc:
            logger.debug("hook systemMessage emit failed: %s", exc)
    from backend.agent.loop_hook_projection import hook_feedback_events

    for event in hook_feedback_events((hook_result,), default_event_name=event_name):
        try:
            await emit(event.type, dict(event.data))
        except Exception as exc:
            logger.debug("hook feedback emit failed: %s", exc)


async def _apply_pre_tool_hook(
    tc: ToolCallEvent,
    tool_ctx: ToolExecutionContext,
) -> ToolResult | None:
    tool = _tool_for_call(tc, tool_ctx.tool_registry) if tool_ctx.tool_registry is not None else None
    if tool is not None and tool.execution_environment_fields:
        from backend.agent.tool_environments import execution_context_for_call
        from backend.environments.errors import ExecutorError

        invalid = validate_tool_input(tool, tc.arguments)
        if invalid:
            return ToolResult(invalid, is_error=True)
        try:
            tool_ctx = execution_context_for_call(tc, tool_ctx, tool)
        except (ValueError, ExecutorError) as error:
            return ToolResult(str(error), is_error=True)
    # Without callbacks this path only normalizes arguments and marks admission.
    # Keep it inline so a no-op cannot consume the tool's execution time slice.
    if (
        tool_ctx.deadline_monotonic is None
        and tool_ctx.cancel_event is None
        and _tool_hook_manager(tool_ctx) is None
        and _tool_lifecycle_runtime(tool_ctx) is None
    ):
        return await _apply_pre_tool_hook_owned(tc, tool_ctx)
    try:
        return await await_preflight(
            _apply_pre_tool_hook_owned(tc, tool_ctx),
            deadline=tool_ctx.deadline_monotonic,
            cancel_event=tool_ctx.cancel_event,
            run_context=tool_ctx.run_context, llm=tool_ctx.llm,
        )
    except PhaseDeadlineExceeded:
        return ToolResult(
            content=f"Turn deadline reached before '{tc.name}' was executed.",
            is_error=True,
            status="timeout",
            display_summary="Tool admission timed out",
        )


async def _apply_pre_tool_hook_owned(
    tc: ToolCallEvent,
    tool_ctx: ToolExecutionContext,
) -> ToolResult | None:
    tc.arguments = dict(tc.arguments or {})
    hook_mgr = _tool_hook_manager(tool_ctx)
    terminal_interaction = (
        tc.name == "write_stdin"
        or (tc.name == "monitor" and tc.arguments.get("action", "status") in {"status", "write_stdin"})
    )
    runtime_control = tc.name == "tool_wait"
    # Native ToolSearch has no Function payload for ordinary tool hooks.
    # Same-named Function calls, including Code Mode searches, keep their hooks.
    if hook_mgr is not None and tc.native_type != "tool_search_call" and tc.name != "exit_plan_mode" and not terminal_interaction and not runtime_control:
        try:
            hook_name, hook_input = _tool_hook_request(tc)
            pre_tool_cwd = _tool_hook_cwd(tc, tool_ctx)
            pre_kwargs: dict[str, Any] = {
                "tool_call_id": tc.id,
                "session_id": tool_ctx.session_id,
                "permission_mode": tool_ctx.permission.mode,
            }
            if pre_tool_cwd is not None:
                pre_kwargs["tool_cwd"] = pre_tool_cwd
            pre = await hook_mgr.run_pre_tool(
                hook_name,
                hook_input,
                **pre_kwargs,
            )
            _record_hook_additional_contexts(pre, tool_ctx)
            await _emit_hook_system_message(tool_ctx, pre, event_name="PreToolUse")
            if pre.has_permission_decision:
                setattr(
                    tc, "_pre_tool_hook_permission_decision", pre.permission_decision
                )
                setattr(
                    tc,
                    "_pre_tool_hook_permission_reason",
                    pre.permission_decision_reason,
                )
            if pre.blocked:
                return ToolResult(
                    content=f"Tool blocked by hook: {pre.message}", is_error=True
                )
            if isinstance(pre.updated_input, dict):
                updated_input = dict(pre.updated_input)
                for field, environment in tool_ctx.named_turn_environments.items():
                    expected = environment.selection.environment_id
                    if field in updated_input and updated_input[field] != expected:
                        return ToolResult(f"PreToolUse hook cannot change the tool environment ({field})", is_error=True)
                    updated_input[field] = expected
                if not tool_ctx.named_turn_environments and tool_ctx.turn_environment is not None:
                    expected_env_id = tool_ctx.turn_environment.selection.environment_id
                    if "environment_id" in updated_input and updated_input["environment_id"] != expected_env_id:
                        return ToolResult("PreToolUse hook cannot change the tool environment (environment_id)", is_error=True)
                    if "environment_id" in tc.arguments and "environment_id" not in updated_input:
                        updated_input["environment_id"] = expected_env_id
                if tc.name == "run_command":
                    if "command" in updated_input:
                        tc.arguments = {**tc.arguments, "command": updated_input["command"]}
                elif tc.name == "exec_command":
                    if "command" in updated_input:
                        tc.arguments = {**tc.arguments, "cmd": updated_input["command"]}
                elif tc.name == "apply_patch":
                    if "command" in updated_input:
                        tc.arguments = {**tc.arguments, "patch": updated_input["command"]}
                else:
                    tc.arguments = updated_input
        except Exception as exc:
            # Pre-tool hooks run inside the call try: a crashing hook
            # yields an error tool_result and the tool does NOT run. The
            # extension path below already fails closed; match it here.
            logger.exception("pre_tool hook failed")
            return ToolResult(
                content=(
                    f"Tool '{tc.name}' was blocked because a PreToolUse hook "
                    f"failed before execution: {exc}"
                ),
                is_error=True,
                status="blocked",
                display_summary="PreToolUse hook failed",
            )
    lifecycle_runtime = _tool_lifecycle_runtime(tool_ctx)
    if lifecycle_runtime is not None:
        try:
            before_tool_call = getattr(lifecycle_runtime, "before_tool_call", None)
            if callable(before_tool_call):
                decision = await before_tool_call(
                    tc.id,
                    tc.name,
                    tc.arguments,
                    signal=tool_ctx.cancel_event,
                    tool_context=tool_ctx,
                )
                if bool(getattr(decision, "block", False)):
                    reason = str(getattr(decision, "reason", "") or "").strip()
                    return ToolResult(
                        content=(
                            reason
                            or f"Tool '{tc.name}' was blocked by an executable extension."
                        ),
                        is_error=True,
                        status="blocked",
                        display_summary="Blocked by extension",
                    )
        except Exception as exc:
            # Pre-execution extension callbacks are a security boundary. A
            # failing callback must not accidentally allow the tool through.
            logger.exception("extension tool_call hook failed")
            return ToolResult(
                content=(
                    f"Tool '{tc.name}' was blocked because an executable extension "
                    f"failed before execution: {exc}"
                ),
                is_error=True,
                status="blocked",
                display_summary="Extension hook failed",
            )
    tc._captured_pre_tool_hook_manager = hook_mgr
    setattr(tc, "_pre_tool_hook_applied", True)
    async_service = tool_ctx.run_context.guardian_async_service if tool_ctx.run_context is not None else None
    if async_service is not None:
        await async_service.on_tool_start(tc, tool_ctx, tool_ctx.tool_registry)
    return None


def _tool_hook_request(tc: ToolCallEvent) -> tuple[str, dict[str, Any]]:
    # Codex's shell hook payload contains only the original command. Its
    # shell/login/tty and permission arguments remain owned by the executor.
    if tc.name == "run_command":
        return "Bash", {"command": tc.arguments.get("command")}
    if tc.name == "exec_command":
        return "Bash", {"command": tc.arguments.get("cmd")}
    if tc.name == "apply_patch":
        return tc.name, {"command": tc.arguments.get("patch")}
    return tc.name, dict(tc.arguments)


def _is_remote_tool_environment(
    tc: ToolCallEvent,
    tool_ctx: ToolExecutionContext,
) -> bool:
    ctx = tool_ctx
    if getattr(ctx, "environment_bindings", None) is not None:
        try:
            ctx = ctx.environment_bindings.admitted_context(tc, ctx)
        except Exception:
            pass
    turn_env = getattr(ctx, "turn_environment", None)
    if turn_env is not None:
        if getattr(turn_env, "is_remote", False):
            return True
        selection = getattr(turn_env, "selection", None)
        sel_env_id = str(getattr(selection, "environment_id", "") or "").strip()
        if sel_env_id and sel_env_id != "local":
            return True
    raw_env_id = (
        str((tc.arguments or {}).get("environment_id") or "").strip()
        if isinstance(tc.arguments, dict)
        else ""
    )
    if raw_env_id and raw_env_id != "local":
        return True
    env_id = str(getattr(ctx, "environment_id", "") or "").strip()
    if env_id and env_id != "local":
        return True
    return False


def _tool_hook_cwd(
    tc: ToolCallEvent,
    tool_ctx: ToolExecutionContext,
) -> str | None:
    """Resolve the local execution cwd for shell hook stdin without altering tool_input.

    Mirrors ``codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs:349-365``
    and ``codex-rs/core/src/tools/approvals.rs:275-278``: local shell commands
    pass their resolved execution cwd separately while remote commands return
    ``None`` so hook stdin retains the host cwd.
    """
    if tc.name not in {"run_command", "exec_command"}:
        return None
    if _is_remote_tool_environment(tc, tool_ctx):
        return None
    bound = _bound_final_tool_request(tc)
    native = getattr(bound, "exec_policy", None) if bound is not None else None
    if native is not None and getattr(native, "command", None) is not None:
        native_cwd = str(getattr(native.command, "cwd", "") or "").strip()
        if native_cwd:
            return os.path.normpath(native_cwd)
    args = tc.arguments if isinstance(tc.arguments, dict) else {}
    raw_cwd = args.get("workdir") if tc.name == "exec_command" else args.get("cwd")
    if not (isinstance(raw_cwd, str) and raw_cwd.strip()):
        raw_cwd = args.get("cwd") if tc.name == "exec_command" else args.get("workdir")
    if isinstance(raw_cwd, str) and raw_cwd.strip():
        candidate = Path(raw_cwd.strip()).expanduser()
        if not candidate.is_absolute():
            base = getattr(tool_ctx, "workspace_root", None)
            if base is not None:
                candidate = Path(base) / candidate
        return os.path.normpath(str(candidate))
    return None


def _tool_lifecycle_runtime(
    tool_ctx: ToolExecutionContext,
) -> Any | None:
    """Resolve the canonical runtime installed by the session composition root."""

    runtime = resolve_lifecycle_runtime(
        run_context=tool_ctx.run_context,
    )
    if runtime is None:
        return None
    if not callable(getattr(runtime, "before_tool_call", None)) and not callable(
        getattr(runtime, "after_tool_call", None)
    ):
        return None
    return runtime


async def _apply_extension_post_tool_hook(
    tc: ToolCallEvent,
    result: ToolResult,
    tool_ctx: ToolExecutionContext,
) -> ToolResult:
    lifecycle_runtime = _tool_lifecycle_runtime(tool_ctx)
    if lifecycle_runtime is None:
        return result
    after_tool_call = getattr(lifecycle_runtime, "after_tool_call", None)
    if not callable(after_tool_call):
        return result
    try:
        patch = await after_tool_call(
            tc.id,
            tc.name,
            tc.arguments,
            result,
            is_error=result.is_error,
            signal=tool_ctx.cancel_event,
            tool_context=tool_ctx,
        )
    except Exception:
        # Post-execution callbacks are observational: record the failure without
        # discarding an already completed tool.
        logger.exception("extension tool_result hook failed")
        return result
    if patch is None:
        return result
    content = result.content
    if bool(getattr(patch, "has_content", False)):
        from backend.agent.content_projection import normalise_content

        content = normalise_content(getattr(patch, "content", content))
    is_error = result.is_error
    patched_error = getattr(patch, "is_error", None)
    if patched_error is not None:
        is_error = bool(patched_error)
    status = result.status
    if patched_error is not None and is_error != result.is_error:
        status = "failed" if is_error else "success"
        if not is_error:
            result = replace(result, error_kind=None, user_summary=None, developer_detail=None,
                projection=None, model_observation=None, provider_error_type=None)
    native_tool_output = result.native_tool_output
    if native_tool_output is not None and content != result.content:
        native_tool_output = content
    return replace(
        result, content=content, is_error=is_error, status=status,
        native_tool_output=native_tool_output,
    )


def _display_path_for_tool_arg(
    raw_path: str, tool_ctx: ToolExecutionContext
) -> tuple[Path, str]:
    if tool_ctx.turn_environment is not None:
        scope = tool_ctx.permission.environment_scope
        resolved = scope.resolve_path(raw_path)
        cwd = scope.resolve_path(scope.cwd_uri)
        return resolved, resolved.relative_to(cwd).as_posix() if resolved.is_relative_to(cwd) else resolved.native
    workspace_root = (
        Path(tool_ctx.workspace_root).resolve() if tool_ctx.workspace_root else None
    )
    path = Path(raw_path)
    resolved = (
        path.resolve()
        if path.is_absolute()
        else ((workspace_root / path).resolve() if workspace_root else path.resolve())
    )
    display_path = raw_path
    if workspace_root:
        try:
            display_path = resolved.relative_to(workspace_root).as_posix()
        except ValueError:
            display_path = resolved.as_posix()
    return resolved, display_path


async def changed_file_event_payload(
    tc: ToolCallEvent,
    tool_ctx: ToolExecutionContext,
    tool_registry: ToolRegistry,
) -> dict[str, Any] | None:
    if not _tool_supports_diff(tc.name, tool_registry):
        return None
    raw_path = str(tc.arguments.get("file_path") or "").strip()
    if not raw_path:
        return None
    resolved, display_path = _display_path_for_tool_arg(raw_path, tool_ctx)
    if tool_ctx.turn_environment is not None:
        from backend.workspace.executor_service import ExecutorWorkspaceService

        async with ExecutorWorkspaceService(tool_ctx) as service:
            existed_before = await service.metadata(resolved) is not None
    else:
        existed_before = resolved.exists()
    event_type = (
        "created" if tc.name == "write_file" and not existed_before else "modified"
    )
    payload = {
        "path": display_path,
        "event": event_type,
    }
    if tool_ctx.turn_environment is not None:
        payload.update(environment_id=tool_ctx.environment_id, path_uri=resolved.uri,
            workspace_root=tool_ctx.permission.environment_scope.cwd_uri)
    elif tool_ctx.workspace_root is not None:
        payload["workspace_root"] = str(tool_ctx.workspace_root)
    return payload


async def run_tool_with_timeout(
    tc: ToolCallEvent,
    tool_registry: ToolRegistry,
    tool_ctx: ToolExecutionContext,
    *,
    iteration_id: str = "",
) -> ToolResult:
    cancel_event = getattr(tool_ctx, "cancel_event", None)
    if cancel_event is not None and cancel_event.is_set():
        raise asyncio.CancelledError

    timeout = _resolve_tool_timeout(tc.name, tool_registry, tc.arguments)
    deadline = getattr(tool_ctx, "deadline_monotonic", None)
    if deadline is not None:
        remaining = float(deadline) - time.monotonic()
        if remaining <= 0:
            return ToolResult(
                content=f"Tool '{tc.name}' was not started because the turn deadline had already expired.",
                is_error=True,
                status="timeout",
                duration_ms=0,
                limitation="turn_deadline",
            )
        elif timeout is None:
            timeout = remaining
        else:
            timeout = min(timeout, remaining)
    execution_tool_ctx = tool_context_with_live_output(
        tc,
        tool_ctx,
        tool_registry,
        iteration_id=iteration_id,
    )
    t0 = time.perf_counter()
    timeout_cleanup_receipt = None
    execution_task = asyncio.create_task(
        run_tool(tc, tool_registry, execution_tool_ctx)
    )
    tool_ctx.cleanup_tasks_by_call[tc.id] = execution_task
    try:
        if timeout is None:
            # Outer turn/batch cancellation must not implicitly transfer
            # ownership to asyncio's await propagation.  Shield the concrete
            # tool task, then handle cancellation below with MiniCode's bounded
            # drain, explicit owner and durable-shaped receipt.
            result = await asyncio.shield(execution_task)
        else:
            done, _ = await asyncio.wait(
                {execution_task},
                timeout=max(0.0, timeout),
            )
            if execution_task in done:
                result = execution_task.result()
            else:
                timeout_cleanup_receipt = await cancel_and_drain_receipt(
                    [execution_task],
                    timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                    label=f"timed out tool {tc.name}",
                    owner=tool_ctx.pending_cleanup_tasks,
                )
                raise asyncio.TimeoutError
    except asyncio.CancelledError:
        cancellation_receipt = await cancel_and_drain_receipt(
            [execution_task],
            timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
            label=f"cancelled tool {tc.name}",
            owner=tool_ctx.pending_cleanup_tasks,
        )
        cleanup_evidence = cancellation_receipt.to_evidence(
            resource_kind="tool", resource_id=tc.id, reason="cancelled"
        )
        nested_receipt = execution_tool_ctx.metadata.get("_registry_cleanup_receipt")
        if isinstance(nested_receipt, dict) and nested_receipt.get("pending"):
            cleanup_evidence.update(
                {
                    "completed": False,
                    "timed_out": True,
                    "pending": int(nested_receipt.get("pending") or 1),
                    "nested_cleanup": dict(nested_receipt),
                }
            )
            if nested_receipt.get("resource_cleanup"):
                cleanup_evidence["resource_cleanup"] = nested_receipt["resource_cleanup"]
        cleanup_evidence.update(
            {
                "side_effect_kind": _tool_side_effect_kind(
                    tc.name, tool_registry, tc.arguments, tool=_tool_for_call(tc, tool_registry)
                ),
                "request_digest": _final_tool_request_digest(tc)
                or canonical_tool_request_digest(tc.name, tc.arguments or {}),
                "retry_safe": False,
                "manual_recovery_required": True,
            }
        )
        cleanup_evidence = _store_tool_cleanup_evidence(
            tool_ctx,
            tc.id,
            cleanup_evidence,
        )
        if cleanup_evidence.get("pending"):
            _watch_cleanup_receipt_settlement(
                execution_task,
                tool_ctx,
                tc.id,
            )
        else:
            tool_ctx.cleanup_tasks_by_call.pop(tc.id, None)
        raise
    except asyncio.TimeoutError as exc:
        if timeout_cleanup_receipt is None:
            # The concrete task raised TimeoutError itself. No watchdog fired
            # and no task was abandoned; preserve that error instead of
            # formatting an absent timeout or inventing pending cleanup.
            tool_ctx.cleanup_tasks_by_call.pop(tc.id, None)
            return _execution_exception_result(exc)
        elapsed = int((time.perf_counter() - t0) * 1000)
        cleanup_evidence = timeout_cleanup_receipt.to_evidence(
            resource_kind="tool",
            resource_id=tc.id,
            reason="timeout",
        )
        nested_receipt = execution_tool_ctx.metadata.get("_registry_cleanup_receipt")
        if isinstance(nested_receipt, dict) and nested_receipt.get("pending"):
            cleanup_evidence.update(
                {
                    "completed": False,
                    "timed_out": True,
                    "pending": int(nested_receipt.get("pending") or 1),
                    "nested_cleanup": dict(nested_receipt),
                }
            )
            if nested_receipt.get("resource_cleanup"):
                cleanup_evidence["resource_cleanup"] = nested_receipt["resource_cleanup"]
        cleanup_evidence["side_effect_kind"] = _tool_side_effect_kind(
            tc.name,
            tool_registry,
            tc.arguments,
            tool=_tool_for_call(tc, tool_registry),
        )
        cleanup_evidence["request_digest"] = _final_tool_request_digest(
            tc
        ) or canonical_tool_request_digest(tc.name, tc.arguments or {})
        cleanup_evidence["retry_safe"] = bool(
            cleanup_evidence.get("completed")
            and _tool_is_idempotent(tc.name, tool_registry, tc.arguments, tool=_tool_for_call(tc, tool_registry))
        )
        cleanup_evidence["manual_recovery_required"] = bool(
            cleanup_evidence.get("pending") or not cleanup_evidence.get("retry_safe")
        )
        cleanup_evidence = _store_tool_cleanup_evidence(
            tool_ctx,
            tc.id,
            cleanup_evidence,
        )
        if cleanup_evidence.get("pending"):
            tool_ctx.pending_cleanup_tasks.add(execution_task)
            _watch_cleanup_receipt_settlement(
                execution_task,
                tool_ctx,
                tc.id,
            )
        else:
            tool_ctx.cleanup_tasks_by_call.pop(tc.id, None)
        return ToolResult(
            content=(
                f"Tool '{tc.name}' timed out after {timeout:g}s. "
                "The operation did not finish and no complete result is available. "
                "Do not retry the identical call until cleanup is confirmed; break the operation into smaller steps or try a different approach."
            ),
            is_error=True,
            duration_ms=elapsed,
            status="timeout",
            limitation="timeout",
            display_summary=f"Timed out: {tc.name}",
            result_kind=result_kind_for_tool(tc.name, tool_registry),
            cleanup_receipt=cleanup_evidence,
        )
    elapsed = int((time.perf_counter() - t0) * 1000)
    tool_ctx.cleanup_tasks_by_call.pop(tc.id, None)
    if result.duration_ms is None:
        result = replace(result, duration_ms=elapsed)
    return result


def _emit_runtime_event(
    tool_ctx: ToolExecutionContext, event: AgentEvent
) -> Awaitable[None] | None:
    emit_event = getattr(tool_ctx, "emit_event", None)
    if emit_event is None:
        return None
    return emit_event(event.type, dict(event.data))


def _tool_runtime_span_event(
    tc: ToolCallEvent,
    tool_ctx: ToolExecutionContext,
    *,
    event: str,
    iteration_id: str = "",
    phase: str = "tool",
    status: str = "running",
    summary: str = "",
    detail: str = "",
    waiting_on: str = "",
    blocking_reason: str = "",
    ui_visible: bool = True,
    duration_ms: int | None = None,
    data: dict[str, Any] | None = None,
) -> AgentEvent:
    payload_data = dict(data or {})
    if detail:
        payload_data["detail"] = detail
    observed_at = int(time.time() * 1000)
    started_at = ended_at = None
    if event == "tool.started":
        started_at = observed_at
        tool_ctx.tool_span_started_at[tc.id] = started_at
        if getattr(tc, "_command_presentation", None) is not None:
            setattr(tc, "_command_execution_started_at", started_at)
    elif event == "tool.completed":
        started_at = tool_ctx.tool_span_started_at.pop(tc.id, observed_at)
        ended_at = max(started_at, observed_at)
        payload_data["service_duration_ms"] = duration_ms
        duration_ms = ended_at - started_at
        if getattr(tc, "_command_presentation", None) is not None and getattr(tc, "_command_execution_started_at", None) is None:
            started_at = ended_at = duration_ms = None
    return runtime_span_from_tool_context(
        event,
        span_id=f"tool:{tc.id}",
        tool_ctx=tool_ctx,
        iteration_id=iteration_id,
        phase=phase,
        status=status,
        label=tc.name,
        summary=summary,
        tool_call_id=tc.id,
        tool_name=tc.name,
        waiting_on=waiting_on,
        blocking_reason=blocking_reason,
        ui_visible=ui_visible,
        started_at=started_at,
        ended_at=ended_at,
        duration_ms=duration_ms,
        data=payload_data or None,
    )


async def _emit_tool_runtime_span(
    tc: ToolCallEvent,
    tool_ctx: ToolExecutionContext,
    *,
    event: str,
    iteration_id: str = "",
    phase: str = "tool",
    status: str = "running",
    summary: str = "",
    detail: str = "",
    waiting_on: str = "",
    blocking_reason: str = "",
    ui_visible: bool = True,
    duration_ms: int | None = None,
    data: dict[str, Any] | None = None,
) -> None:
    pending = _emit_runtime_event(
        tool_ctx,
        _tool_runtime_span_event(
            tc,
            tool_ctx,
            event=event,
            iteration_id=iteration_id,
            phase=phase,
            status=status,
            summary=summary,
            detail=detail,
            waiting_on=waiting_on,
            blocking_reason=blocking_reason,
            ui_visible=ui_visible,
            duration_ms=duration_ms,
            data=data,
        ),
    )
    if pending is not None:
        await pending


async def _emit_tool_first_output_span(
    tc: ToolCallEvent,
    tool_ctx: ToolExecutionContext,
    *,
    iteration_id: str = "",
    detail: str = "",
) -> None:
    first_output_key = "_tool_first_output_ids"
    raw_ids = tool_ctx.metadata.setdefault(first_output_key, set())
    if isinstance(raw_ids, set):
        if tc.id in raw_ids:
            return
        raw_ids.add(tc.id)
    elif isinstance(raw_ids, list):
        if tc.id in raw_ids:
            return
        raw_ids.append(tc.id)
    else:
        tool_ctx.metadata[first_output_key] = {tc.id}
    await _emit_tool_runtime_span(
        tc,
        tool_ctx,
        event="tool.first_output",
        iteration_id=iteration_id,
        phase="tool",
        status="running",
        summary=f"Streaming output from {tc.name}",
        detail=detail,
    )


_STREAMED_TOOL_OUTPUT_IDS_KEY = "_streamed_tool_output_ids"


def _mark_tool_output_streamed(
    tool_ctx: ToolExecutionContext, tool_call_id: str
) -> None:
    raw_ids = tool_ctx.metadata.setdefault(_STREAMED_TOOL_OUTPUT_IDS_KEY, set())
    if isinstance(raw_ids, set):
        raw_ids.add(tool_call_id)
        return
    if isinstance(raw_ids, list):
        raw_ids.append(tool_call_id)
        return
    tool_ctx.metadata[_STREAMED_TOOL_OUTPUT_IDS_KEY] = {tool_call_id}


def _tool_output_was_streamed(
    tool_ctx: ToolExecutionContext, tool_call_id: str
) -> bool:
    raw_ids = tool_ctx.metadata.get(_STREAMED_TOOL_OUTPUT_IDS_KEY)
    return isinstance(raw_ids, (set, list, tuple)) and tool_call_id in raw_ids


def tool_call_event_payload(tc: ToolCallEvent, tool_ctx: ToolExecutionContext, data: dict[str, Any]) -> dict[str, Any]:
    """Bind a producer fact to the actual invocation, preserving its own id."""
    payload = {**data, "tool_call_id": tc.id, "call_source": asdict(tool_ctx.source_for_call(tc.id))}
    payload.setdefault("conversation_id", tool_ctx.conversation_id)
    turn_id = tool_ctx.turn_id
    if turn_id:
        payload["turn_id"] = turn_id
    return payload


def tool_context_with_live_output(
    tc: ToolCallEvent,
    tool_ctx: ToolExecutionContext,
    tool_registry: ToolRegistry,
    *,
    iteration_id: str = "",
) -> ToolExecutionContext:
    from backend.agent.tool_environments import execution_context_for_call

    tool_ctx = execution_context_for_call(tc, tool_ctx, _tool_for_call(tc, tool_registry))
    if tool_ctx.turn_environment is not None:
        tool_ctx.metadata.setdefault("_executor_read_file_hashes", {})
    shared_streamed_ids = tool_ctx.metadata.setdefault(
        _STREAMED_TOOL_OUTPUT_IDS_KEY,
        set(),
    )
    call_metadata = dict(tool_ctx.metadata)
    call_metadata[_STREAMED_TOOL_OUTPUT_IDS_KEY] = shared_streamed_ids
    call_metadata.pop("source_agent_message_encrypted", None)
    native_message_tools = {"spawn_agent", "send_message", "followup_task"}
    if tc.native_namespace and tc.native_name in native_message_tools:
        call_metadata["source_agent_message_encrypted"] = not (
            tc.native_namespace == "collaboration" and tc.encrypted_function_args == []
        )
    if tc.name in native_message_tools and tool_ctx.source_for_call(tc.id).kind == "code_mode":
        from backend.tools.toolset_runtime import resolve_context_toolset_policy

        policy = resolve_context_toolset_policy(tool_ctx.permission, call_metadata)
        if policy.coordination_options is not None:
            call_metadata["source_agent_message_encrypted"] = False
    from backend.permissions.grants import permission_context_with_grants

    call_context = replace(
        tool_ctx,
        permission=permission_context_with_grants(tool_ctx.permission, tool_ctx),
        tool_call_id=tc.id,
        iteration_id=iteration_id,
        metadata=call_metadata,
        authorization_digest=_final_tool_request_digest(tc),
        authorization_policy_identity=(
            _bound_final_tool_request(tc).policy_identity
            if _bound_final_tool_request(tc) is not None else tc.name
        ),
        exec_policy_decision=(_bound_final_tool_request(tc).exec_policy if _bound_final_tool_request(tc) is not None else None),
        final_tool_request=_bound_final_tool_request(tc),
    )
    producer_context = call_context
    if producer_context.emit_event is not None:
        async def emit_call_event(kind: str, data: dict[str, Any]) -> None:
            await producer_context.emit_event(kind, tool_call_event_payload(tc, producer_context, data))
        call_context = replace(call_context, emit_event=emit_call_event)
    if not _tool_streams_output(tc.name, tool_registry):
        return call_context
    emit_event = getattr(call_context, "emit_event", None)
    fallback_stream = getattr(call_context, "stream_callback", None)
    if emit_event is None and fallback_stream is None:
        return call_context

    async def _stream_tool_output(output: str, stream: str = "stdout") -> None:
        if not output:
            return
        stream_name = stream if stream in {"stdout", "stderr"} else "stdout"
        await _emit_tool_first_output_span(
            tc,
            call_context,
            iteration_id=iteration_id,
            detail=f"Received {stream_name} output",
        )
        _mark_tool_output_streamed(call_context, tc.id)
        if emit_event is not None:
            payload = {
                "id": tc.id,
                "output": output,
                "stream": stream_name,
                "iteration_id": iteration_id,
                "step_id": tc.id,
            }
            turn_id = _tool_turn_id(call_context)
            if turn_id:
                payload["turn_id"] = turn_id
            await emit_event(
                "tool_output_delta",
                payload,
            )
            return
        if fallback_stream is not None:
            try:
                parameters = tuple(
                    inspect.signature(fallback_stream).parameters.values()
                )
                accepts_varargs = any(
                    parameter.kind == inspect.Parameter.VAR_POSITIONAL
                    for parameter in parameters
                )
                positional_count = sum(
                    parameter.kind
                    in {
                        inspect.Parameter.POSITIONAL_ONLY,
                        inspect.Parameter.POSITIONAL_OR_KEYWORD,
                    }
                    for parameter in parameters
                )
            except (TypeError, ValueError):
                accepts_varargs = False
                positional_count = 1
            callback_args = (output, stream_name, tc.id)
            result = fallback_stream(
                *(
                    callback_args
                    if accepts_varargs
                    else callback_args[:positional_count]
                )
            )
            if inspect.isawaitable(result):
                await result

    return replace(call_context, stream_callback=_stream_tool_output)


def tool_result_diff(
    result: ToolResult,
    proposed_diff: dict[str, Any] | None,
    *,
    status: str | None = None,
) -> dict[str, Any] | None:
    if "committed_diff" in result.runtime_metadata:
        return result.runtime_metadata["committed_diff"]
    if result.is_error or status_for_result(result, status) != "success":
        return None
    return proposed_diff


async def preextract_node_repl_evidence(
    tc: ToolCallEvent,
    result: ToolResult,
    tool_ctx: ToolExecutionContext | None,
) -> list[Any] | None:
    """Offload heavy PIL image decoding for Node REPL review evidence off the event loop."""
    from backend.mcp.registry import MCPAcceptedResultIdentity

    mcp_identity = result.runtime_metadata.get("mcp_accepted_result_identity")
    result_accepted = result.post_tool_use_output is None or not result.post_tool_use_output.should_block
    if not (result_accepted and isinstance(mcp_identity, MCPAcceptedResultIdentity)):
        return None
    if tool_ctx is None or tool_ctx.run_context is None or tool_ctx.model_execution is None:
        return None
    node_repl = tool_ctx.run_context.node_repl_review_evidence
    extract_async = getattr(node_repl, "extract_mcp_result_items_async", None)
    if not callable(extract_async):
        return None
    return await extract_async(
        server=mcp_identity.server,
        source=tool_ctx.source_for_call(tc.id),
        result=result,
        execution=tool_ctx.model_execution,
        connector_id=getattr(mcp_identity, "connector_id", None),
    )


def store_result(
    tc: ToolCallEvent,
    result: ToolResult,
    ctx: ContextBuilder,
    state: AgentState,
    status: str | None = None,
    diff: dict[str, Any] | None = None,
    iteration_id: str = "",
    turn_id: str = "",
    tool_ctx: ToolExecutionContext | None = None,
    tool_registry: ToolRegistry | None = None,
    append_context_result: Callable[..., None] | None = None,
    preextracted_node_repl_items: list[Any] | None = None,
) -> AgentEvent:
    from backend.tools.base import MAX_TOOL_RESULT_CHARS, truncate_tool_result

    owner = tool_ctx.run_context if tool_ctx is not None else None
    if owner is not None and not owner.is_subagent and owner.goal_accounting is not None:
        if owner.goal_accounting.conversation_id == tool_ctx.conversation_id:
            owner.goal_accounting.record_activity()
    final_status = status_for_result(result, status)
    # Source's native search call completes with an empty tool list on failure.
    # Keep its wire type at the execution boundary, independently of UI status.
    if tc.native_type == "tool_search_call" and result.tool_search_output is None:
        result = replace(result, tool_search_output=[])
    diff = tool_result_diff(result, diff, status=final_status)
    result_kind = result.result_kind or result_kind_for_tool(tc.name, tool_registry)
    limitation = result.limitation or ""
    started_at = _tool_start_times(state).get(tc.id)
    duration_ms = result.duration_ms
    command_presentation = getattr(tc, "_command_presentation", None)
    command_execution_started_at = getattr(tc, "_command_execution_started_at", None)
    if command_presentation is not None and command_execution_started_at is None:
        # An approved/declined proposal is not an OS execution measurement.
        duration_ms = None
    elif duration_ms is None and isinstance(started_at, (int, float)):
        duration_ms = int(max(0.0, time.time() - started_at) * 1000)

    # Per-tool result budget. Tools that self-bound and artifact their overflow
    # (read_file, web_fetch, run_command) set max_result_chars=None to opt out of
    # the backstop, so their compact summary isn't truncated a second time.
    cap: int | None = MAX_TOOL_RESULT_CHARS
    if tool_registry is not None:
        tool_obj = _tool_for_call(tc, tool_registry)
        if tool_obj is not None:
            cap = getattr(tool_obj, "max_result_chars", MAX_TOOL_RESULT_CHARS)
    result_for_issue = result
    result = _force_artifact_for_oversized_tool_result(
        tc,
        result,
        tool_ctx,
        inline_limit=cap,
    )
    if cap is None:
        truncated = result
    else:
        truncated = replace(result, content=truncate_tool_result(result.content, cap))
    display_summary = display_summary_for_result(
        tc,
        truncated,
        status=final_status,
        diff=diff,
        tool_registry=tool_registry,
    )
    from backend.agent.command_actions import command_actions_for_tool

    command_actions = command_actions_for_tool(tc.name, tc.arguments, getattr(tool_ctx, "workspace_root", None))
    issue = classify_tool_issue(tc, result_for_issue, final_status)
    issue_projection = issue.projection if issue else ""
    tool_projection = projection_for_tool(tc.name, tool_registry)
    visibility = (
        tool_projection.visibility
        if final_status == "success" and not truncated.is_error
        else tool_projection.failure_visibility
    )
    side_effect_kind = _tool_side_effect_kind(tc.name, tool_registry, tc.arguments, tool=_tool_for_call(tc, tool_registry))
    idempotent = (
        _tool_is_idempotent(tc.name, tool_registry, tc.arguments, tool=_tool_for_call(tc, tool_registry))
        if tool_registry is not None
        else False
    )
    idempotency_key = ""
    if tool_registry is not None:
        tool_obj = _tool_for_call(tc, tool_registry)
        get_key = getattr(tool_obj, "idempotency_key", None)
        if callable(get_key):
            try:
                idempotency_key = str(get_key(tc.arguments) or "")
            except Exception:
                idempotency_key = ""
    truncated = replace(
        truncated,
        status=final_status,
        duration_ms=duration_ms,
        display_summary=display_summary,
        result_kind=result_kind,
        limitation=limitation or truncated.limitation,
    )
    context_result = replace(truncated, runtime_metadata={**truncated.runtime_metadata,
        "_private_model_only": tool_projection.private_model_only})
    if tool_ctx is not None and tool_ctx.result_sink is not None:
        # Code-mode consumes the actual tool output; only the script's chosen
        # output enters the model transcript. State/UI/artifact effects below
        # still use the normal bounded representation.
        tool_ctx.result_sink(tc, replace(context_result, content=result_for_issue.content))
    else:
        (append_context_result or ctx.append_tool_result)(
            tc.id, tc.name, context_result,
            conversation_id=str(getattr(tool_ctx, "conversation_id", "") or ""),
            workspace_root=getattr(tool_ctx, "workspace_root", None),
        )
    from backend.mcp.registry import MCPAcceptedResultIdentity

    mcp_identity = result.runtime_metadata.get("mcp_accepted_result_identity")
    result_accepted = result.post_tool_use_output is None or not result.post_tool_use_output.should_block
    if result_accepted and isinstance(mcp_identity, MCPAcceptedResultIdentity) and tool_ctx is not None and tool_ctx.run_context is not None:
        node_repl = tool_ctx.run_context.node_repl_review_evidence
        if node_repl is not None and tool_ctx.model_execution is not None:
            accept_kwargs: dict[str, Any] = {
                "server": mcp_identity.server,
                "tool": mcp_identity.tool,
                "source": tool_ctx.source_for_call(tc.id),
                "call_id": tc.id,
                "result": result,
                "execution": tool_ctx.model_execution,
                "connector_id": getattr(mcp_identity, "connector_id", None),
            }
            if preextracted_node_repl_items is not None:
                accept_kwargs["preextracted_items"] = preextracted_node_repl_items
            node_repl.accept_mcp_result(**accept_kwargs)
    committed_record = state.record_tool_call(
        tc.name,
        tc.arguments,
        context_result.content if tc.name == "request_user_input" or tc.name in CONTEXT_TOOL_NAMES else context_result.to_context_string(),
        artifact_id=truncated.artifact_id,
        is_error=truncated.is_error,
        mutates=_tool_mutates(tc.name, tool_registry, tc.arguments, tool=_tool_for_call(tc, tool_registry)),
        status=final_status,
        source_url=truncated.source_url,
        extraction_status=truncated.extraction_status,
        content_preview=truncated.content_preview,
        evidence_type=truncated.evidence_type,
        provider=truncated.provider,
        provider_error_type=truncated.provider_error_type,
        error_kind=issue.error_kind if issue else None,
        user_summary=issue.user_summary if issue else None,
        developer_detail=issue.developer_detail if issue else None,
        recoverable=issue.recoverable if issue else True,
        projection=issue.projection if issue else None,
        model_observation=issue.model_observation if issue else None,
        turn_id=turn_id or None,
        iteration_id=iteration_id or f"iter:{max(1, state.iterations)}",
        request_digest=truncated.request_digest,
        cleanup_receipt=truncated.cleanup_receipt,
        artifact_kind=truncated.artifact_kind,
        artifact_media_type=truncated.artifact_media_type,
        artifact_bytes=truncated.artifact_bytes,
        delegations=truncated.runtime_metadata.get("delegations"),
        command_id=str(truncated.runtime_metadata.get("command_id") or ""),
        output_cursor=truncated.runtime_metadata.get("next_cursor"),
        call_source=asdict(tool_ctx.source_for_call(tc.id)) if tool_ctx is not None and tool_ctx.source_for_call(tc.id).kind != "direct" else None,
        tool_call_id=tc.id,
        command_actions=command_actions,
        terminal_interactions=truncated.runtime_metadata.get("terminal_interactions"),
        stdout_preview=truncated.runtime_metadata.get("stdout_preview"),
        stderr_preview=truncated.runtime_metadata.get("stderr_preview"),
        exit_code=truncated.runtime_metadata.get("exit_code"),
        recipient_id=(truncated.runtime_metadata.get("recipient_id") if tc.name in {"interrupt_agent", "task_stop"} else
            truncated.runtime_metadata.get("recipient") if tc.name in {"send_message", "followup_task"} and truncated.runtime_metadata.get("recipient") not in {None, "*"} else None),
        recipient_ids=truncated.runtime_metadata.get("recipient_ids") if tc.name in {"send_message", "followup_task"} else None,
    )
    if tool_ctx is not None and tool_ctx.run_context is not None and tool_ctx.run_context.tool_execution_gate is not None:
        tool_ctx.run_context.tool_execution_gate.complete(tc.id)
    if tool_ctx is not None and tool_ctx.run_context is not None and tool_ctx.run_context.guardian_async_service is not None:
        tool_ctx.run_context.guardian_async_service.on_tool_finish(tc.id)
    if truncated.evidence_type:
        state.evidence_records.append(
            EvidenceRecord(
                source_url=truncated.source_url or "",
                source_name=truncated.provider or "",
                retrieved_at=time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                evidence_type=truncated.evidence_type,
                tool_call_id=tc.id,
                tool_name=tc.name,
            )
        )
    result_event = AgentEvent.tool_result(
        id=tc.id,
        summary=truncated.content,
        artifact_id=truncated.artifact_id,
        is_error=truncated.is_error,
        diff=diff,
        source_url=truncated.source_url,
        extraction_status=truncated.extraction_status,
        content_preview=truncated.content_preview,
        evidence_type=truncated.evidence_type,
        status=final_status,
        duration_ms=duration_ms,
        display_summary=display_summary,
        result_kind=result_kind,
        activity_kind=tool_projection.activity_kind,
        visibility=visibility,
        limitation=limitation or truncated.limitation or "",
        provider=truncated.provider or "",
        provider_error_type=truncated.provider_error_type or "",
        error_info=issue.to_dict() if issue else None,
        error_kind=issue.error_kind if issue else "",
        user_summary=issue.user_summary if issue else "",
        developer_detail=issue.developer_detail if issue else "",
        recoverable=issue.recoverable if issue else True,
        projection=issue_projection,
        turn_id=turn_id,
        group_id=iteration_id,
        step_id=tc.id,
        iteration_id=iteration_id,
        phase="tool",
        side_effect_kind=side_effect_kind,
        idempotent=idempotent,
        idempotency_key=idempotency_key,
        cleanup_receipt=truncated.cleanup_receipt,
        output_files=truncated.output_files,
        superseded_tool_call_ids=truncated.superseded_tool_call_ids,
        removed_file_paths=truncated.removed_file_paths,
        request_digest=truncated.request_digest,
        artifact_kind=truncated.artifact_kind or "",
        artifact_media_type=truncated.artifact_media_type or "",
        artifact_bytes=truncated.artifact_bytes,
        delegations=truncated.runtime_metadata.get("delegations"),
        command_actions=command_actions,
    )
    # Transport consumers add their own owner/envelope fields to event.data.
    from backend.mcp.app_runtime import MCPAppReceipt

    app_receipt = truncated.runtime_metadata.get("mcp_app_receipt")
    if isinstance(mcp_identity, MCPAcceptedResultIdentity) and isinstance(app_receipt, MCPAppReceipt):
        result_event.data.update(app_receipt.public_fields())
    mcp_source = truncated.runtime_metadata.get("mcp_source")
    if (isinstance(mcp_identity, MCPAcceptedResultIdentity) and isinstance(mcp_source, dict)
            and mcp_source.get("server") == mcp_identity.server
            and mcp_source.get("tool") == mcp_identity.tool
            and isinstance(mcp_source.get("result_meta"), dict)):
        result_event.data["mcp_source"] = {
            "server": mcp_identity.server, "tool": mcp_identity.tool,
            "result_meta": {key: deepcopy(mcp_source["result_meta"][key]) for key in
                ("openai/resourceActivities", "openai/toolSource", "codex/toolSurface", "browser_use") if key in mcp_source["result_meta"]},
        }
        if isinstance(mcp_source.get("plugin_id"), str):
            result_event.data["mcp_source"]["plugin_id"] = mcp_source["plugin_id"]
    if command_presentation is not None:
        result_event.data["command_presentation"] = deepcopy(command_presentation)
        result_event.data["streaming_announcement"] = False
        if command_execution_started_at is not None:
            result_event.data["execution_started_at"] = command_execution_started_at
    for key in ("stdout_preview", "stderr_preview", "exit_code", "command_id", "process_status"):
        if truncated.runtime_metadata.get(key) is not None:
            result_event.data[key] = truncated.runtime_metadata[key]
    terminal_interactions = truncated.runtime_metadata.get("terminal_interactions")
    if isinstance(terminal_interactions, list) and terminal_interactions:
        result_event.data["terminal_interactions"] = deepcopy(terminal_interactions)
        cmd_id = str(truncated.runtime_metadata.get("command_id") or "").strip()
        if cmd_id and tc.name in {"monitor", "write_stdin"}:
            for prior in reversed(state.tool_calls[:-1]):
                if prior.command_id == cmd_id and prior.tool_name in {"run_command", "exec_command", "bash", "shell_command"}:
                    prior.terminal_interactions = deepcopy(terminal_interactions)
                    break
    if isinstance(truncated.runtime_metadata.get("image_generation"), dict):
        result_event.data["image_generation"] = deepcopy(truncated.runtime_metadata["image_generation"])
    if isinstance(truncated.runtime_metadata.get("dynamic_content_items"), list):
        result_event.data["dynamic_content_items"] = deepcopy(truncated.runtime_metadata["dynamic_content_items"])
    if isinstance(truncated.runtime_metadata.get("dynamic_tool_identity"), dict):
        result_event.data["dynamic_tool_identity"] = deepcopy(truncated.runtime_metadata["dynamic_tool_identity"])
    if committed_record.recipient_id is not None:
        result_event.data["recipient_id"] = committed_record.recipient_id
    if committed_record.recipient_ids:
        result_event.data["recipient_ids"] = list(committed_record.recipient_ids)
    if truncated.external_context and not truncated.is_error:
        result_event.data["external_context"] = True
    # Keep the completed observation independent before that mutable handoff.
    result_event.data["completed_at_ms"] = int(time.time() * 1000)
    if tool_projection.private_model_only:
        result_event.data["private_model_only"] = True
        committed_record.private_model_only = True
    committed_record.result_payload = deepcopy(result_event.data)
    if truncated.mcp_result is not None:
        committed_record.result_payload["mcp_result"] = deepcopy(truncated.mcp_result)
        if isinstance(mcp_identity, MCPAcceptedResultIdentity):
            result_event.data["mcp_result"] = deepcopy(committed_record.result_payload["mcp_result"])
    if truncated.code_mode_output is not None:
        committed_record.result_payload["code_mode_output"] = deepcopy(truncated.code_mode_output)
        committed_record.result_payload["code_mode_raw_output"] = deepcopy(truncated.runtime_metadata["code_mode_raw_output"])
    if truncated.history_notes_output is not None:
        committed_record.result_payload["history_notes_output"] = deepcopy(truncated.history_notes_output)
    if truncated.tool_search_output is not None:
        committed_record.result_payload["tool_search_output"] = deepcopy(truncated.tool_search_output)
    if truncated.native_tool_output is not None:
        committed_record.result_payload["native_tool_output"] = deepcopy(truncated.native_tool_output)
    return result_event


def store_result_events(
    tc: ToolCallEvent,
    result: ToolResult,
    ctx: ContextBuilder,
    state: AgentState,
    *,
    status: str | None = None,
    diff: dict[str, Any] | None = None,
    iteration_id: str = "",
    turn_id: str = "",
    tool_ctx: ToolExecutionContext | None = None,
    tool_registry: ToolRegistry | None = None,
    append_context_result: Callable[..., None] | None = None,
    preextracted_node_repl_items: list[Any] | None = None,
) -> list[AgentEvent]:
    image_artifact_events: list[AgentEvent] = []
    # MCP images selected through Code Mode are presented by the cell output.
    # Direct calls have no cell presenter and publish their raw image blocks here.
    if (result.images and tc.name.startswith("mcp__") and tool_ctx is not None
            and tool_ctx.result_sink is None):
        for image in result.images:
            media_type = image["media_type"]
            body = base64.b64decode(image["data"], validate=True)
            artifact_id = tool_ctx.artifact_store.save(image["data"], source=tc.name, type="image",
                media_type=media_type, conversation_id=tool_ctx.conversation_id,
                workspace_root=artifact_owner_workspace_root(tool_ctx))
            image_artifact_events.append(AgentEvent("artifact.preview", {
                "artifact_id": artifact_id, "conversation_id": tool_ctx.conversation_id,
                "message_id": str(tool_ctx.metadata.get("assistant_message_id") or ""),
                "kind": "image", "media_type": media_type, "summary": "MCP image",
                "bytes": len(body),
                "source": "tool", "tool_call_id": tc.id, "operation": tc.name,
                **({"call_source": asdict(tool_ctx.source_for_call(tc.id))} if tool_ctx.source_for_call(tc.id).kind != "direct" else {}),
            }))
        first = image_artifact_events[0].data
        result = replace(result, artifact_id=result.artifact_id or first["artifact_id"],
            artifact_kind=result.artifact_kind or "image", artifact_media_type=result.artifact_media_type or first["media_type"],
            artifact_bytes=result.artifact_bytes if result.artifact_bytes is not None else first["bytes"])
    audio_events: list[AgentEvent] = []
    # Nested code-mode calls keep their raw audio for selection by audio().
    # Direct calls whose audio is delivered natively via native_tool_output
    # (such as dynamic tools) preserve raw model audio rather than replacing it
    # with playback-only text notes.
    if result.audios and result.native_tool_output is None and tool_ctx is not None and tool_ctx.result_sink is None:
        references = []
        for audio in result.audios:
            media_type = audio["media_type"].lower()
            if media_type not in AUDIO_MEDIA_EXTENSIONS:
                raise ValueError(f"Unsupported audio output media type: {media_type}")
            body = base64.b64decode(audio["data"], validate=True)
            artifact_id = tool_ctx.artifact_store.save(audio["data"], source=tc.name, type="audio",
                media_type=media_type, conversation_id=tool_ctx.conversation_id,
                workspace_root=artifact_owner_workspace_root(tool_ctx))
            references.append(f"{artifact_id} ({media_type}, {len(body)} bytes)")
            audio_events.append(AgentEvent("artifact.preview", {
                "artifact_id": artifact_id, "conversation_id": tool_ctx.conversation_id,
                "message_id": str(tool_ctx.metadata.get("assistant_message_id") or ""),
                "kind": "file", "media_type": media_type, "summary": "音频输出", "bytes": len(body),
            }))
        first = audio_events[0].data
        result = replace(result, content=result.content + "\n\nAudio outputs available for playback (not transcribed):\n" + "\n".join(references),
            artifact_id=result.artifact_id or first["artifact_id"],
            artifact_kind=result.artifact_kind or "file", artifact_media_type=result.artifact_media_type or first["media_type"],
            artifact_bytes=result.artifact_bytes if result.artifact_bytes is not None else first["bytes"])
    resource_events: list[AgentEvent] = []
    if tool_ctx is not None:
        for resource in result.runtime_metadata.get("mcp_resource_artifacts", []):
            media_type = resource["media_type"]
            resource_events.append(AgentEvent("artifact.preview", {
                "artifact_id": resource["artifact_id"],
                "conversation_id": tool_ctx.conversation_id,
                "message_id": str(tool_ctx.metadata.get("assistant_message_id") or ""),
                "kind": "image" if media_type.startswith("image/") else "file",
                "media_type": media_type,
                "summary": resource["uri"],
                "bytes": resource["bytes"],
                "source": "tool", "tool_call_id": tc.id, "operation": tc.name,
                **({"call_source": asdict(tool_ctx.source_for_call(tc.id))} if tool_ctx.source_for_call(tc.id).kind != "direct" else {}),
            }))
    event = store_result(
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
    image_events: list[AgentEvent] = []
    # A nested code-mode call returns its image to the cell.  Only the cell's
    # selected output may publish it; otherwise generatedImage() publishes the
    # same image a second time (or an unselected image appears on its own).
    if (result.result_kind == "image_generation" and not result.is_error
            and (tool_ctx is None or tool_ctx.result_sink is None)):
        for image in result.images:
            if not isinstance(image, dict):
                continue
            image_data = str(image.get("data") or "").strip()
            media_type = str(image.get("media_type") or "image/png").strip()
            if image_data:
                image_event = AgentEvent.image_chunk(image_data, media_type)
                image_event.data["tool_call_id"] = tc.id
                image_events.append(image_event)
    # Keep the terminal tool_result last because runtime-span settlement reads
    # the final emitted event as the authoritative tool completion record.
    return [*image_artifact_events, *audio_events, *resource_events, *image_events, event]


def _resolve_workspace_path_for_diff(
    file_path: str, workspace_root: Path | str | None
) -> Path:
    path = Path(str(file_path))
    if path.is_absolute():
        return path.resolve()
    if workspace_root:
        # Resolve so "sub/../sub/a.txt" and "./sub/a.txt" collapse to the same
        # key read_file recorded (which always .resolve()s). Without this, a
        # legitimately-read file could be rejected on a spelling variation with
        # a "re-read the file" error that won't fix it.
        return (Path(workspace_root).resolve() / path).resolve()
    return path.resolve()


def generate_diff(
    tool_name: str,
    args: dict[str, Any],
    *,
    workspace_root: Path | str | None = None,
    tool_ctx: ToolExecutionContext | None = None,
) -> dict[str, Any] | None:
    read_time_hashes = _read_time_hashes(tool_ctx)
    if tool_name == "write_file":
        file_path = args.get("file_path", "")
        content = args.get("content", "")
        if file_path:
            resolved_path = _resolve_workspace_path_for_diff(
                str(file_path), workspace_root
            )
            return generate_file_diff_payload(str(resolved_path), content)
    elif tool_name == "edit_file":
        file_path = args.get("file_path", "")
        old_string = args.get("old_string", "")
        new_string = args.get("new_string", "")
        if file_path and old_string:
            resolved_path = _resolve_workspace_path_for_diff(
                str(file_path), workspace_root
            )
            return generate_edit_diff_payload(
                str(resolved_path),
                old_string,
                new_string,
                replace_all=args.get("replace_all", False),
            )
    elif tool_name == "apply_patch":
        from backend.tools.apply_patch import build_apply_patch_diff_payload

        patch_text = args.get("patch")
        if isinstance(patch_text, str):
            expected_hashes: dict[str, str] = {}
            payload = build_apply_patch_diff_payload(
                patch_text,
                tool_ctx,
                expected_hashes=expected_hashes,
            )
            if payload is not None:
                args["_expected_hashes"] = expected_hashes
            return payload
    elif tool_name in {"run_command", "exec_command"}:
        command = str(args.get("command") if "command" in args else args.get("cmd") or "")
        if command:
            from backend.tools.apply_patch import build_apply_patch_diff_payload
            from backend.tools.apply_patch_parser import ApplyPatchError, extract_intercepted_apply_patch
            from backend.tools.command_tool import _rebase_intercepted_patch_for_context

            try:
                intercepted = extract_intercepted_apply_patch(command)
            except ApplyPatchError:
                intercepted = None
            if intercepted is not None:
                patch_text, cd_dir = intercepted
                native = getattr(tool_ctx, "exec_policy_decision", None) if tool_ctx is not None else None
                effective_cwd = str(
                    native.command.cwd
                    if native is not None
                    else (args.get("cwd") or args.get("workdir") or workspace_root or ".")
                )
                try:
                    rebased = _rebase_intercepted_patch_for_context(
                        patch_text,
                        cd_dir=cd_dir,
                        effective_cwd=effective_cwd,
                        context=tool_ctx,
                    )
                except (ApplyPatchError, ValueError):
                    return None
                expected_hashes = {}
                payload = build_apply_patch_diff_payload(
                    rebased,
                    tool_ctx,
                    expected_hashes=expected_hashes,
                )
                if payload is not None:
                    args["_expected_hashes"] = expected_hashes
                return payload
    return None


def inject_expected_hash(
    args: dict[str, Any],
    file_path: str,
    *,
    read_time_hashes: dict[str, str] | None = None,
) -> None:
    if str(args.get("expected_hash") or "").strip():
        return
    path = Path(str(file_path))
    path_key = (
        canonical_path_mapping_key(read_time_hashes, path)
        if isinstance(read_time_hashes, dict)
        else canonical_file_path_key(path)
    )
    # Prefer the READ-TIME content hash (recorded by read_file) so the
    # "file changed since read" guard spans the read->write window. Existing
    # files without a recorded read deliberately keep an empty expected_hash:
    # edit_file/write_file reject them with the read-before-edit
    # contract instead of blessing a blind edit with a hash read
    # immediately before execution.
    if isinstance(read_time_hashes, dict) and read_time_hashes.get(path_key):
        expected_hash = read_time_hashes.pop(path_key)
        read_time_hashes[path_key] = expected_hash
        args["expected_hash"] = expected_hash
        return
    if not path.exists():
        args["expected_hash"] = ""
        return
    args["expected_hash"] = ""
