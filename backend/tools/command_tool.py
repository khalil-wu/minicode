"""Shell command execution tool.

Foreground and background commands share the same shell and sandbox policy.
Shell/login and PTY selection travel through the same sandbox/process owner
as plain pipe commands. The public command stays separate from execution argv.
"""

from __future__ import annotations

import asyncio
import logging
from copy import deepcopy
from dataclasses import replace
import os
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any

from backend.artifact.store import ArtifactStore
from backend.async_cleanup import to_thread_cancel_safe
from backend.terminal.task_output import preview_text_output
from backend.tools.output_limits import TASK_OUTPUT_DEFAULT_CHARS, TASK_OUTPUT_MAX_CHARS
from backend.agent.tool_result_persistence import persist_tool_result
from backend.sandbox import SandboxPolicy, SandboxResult, SandboxRunner
from backend.sandbox.runner import cleanup_captured_output, read_captured_output
from backend.tools.base import (
    TOOL_SIDE_EFFECT_EXTERNAL,
    MAX_TOOL_RESULT_BYTES,
    MAX_TOOL_RESULT_LINES,
    BaseTool,
    PermissionLevel,
    ToolResult,
    ToolSchema,
    truncate_text_tail,
)

from backend.tools.command_support import (
    _as_bool,
    _coerce_timeout,
    _model_shell_description,
    _validated_env,
    _windows_command_portability_hint,
    _workspace_sandbox_policy,
    DEFAULT_COMMAND_YIELD_MS,
    DEFAULT_MAX_OUTPUT_TOKENS,
    DEFAULT_TIMEOUT,
    MAX_TIMEOUT_SECONDS,
    UNIFIED_EXEC_OUTPUT_SCHEMA,
    approx_token_count,
    command_wait_ms,
    command_login_allowed,
    command_shell_argv,
    command_sandbox_recovery_hint,
    MAX_COMMAND_YIELD_MS,
    native_exec_wait_ms,
    parse_max_output_tokens,
    truncate_output_to_token_budget,
)
from backend.tools.path_resolution import _is_bypass_mode
from backend.permissions.grants import current_granted_permissions, sandbox_policy_with_grants, permission_profile_allows_path
from backend.tools.source_tool_gates import context_unified_exec_enabled, context_unified_exec_tty_enabled

if TYPE_CHECKING:
    from backend.permissions.context import ToolExecutionContext
    from backend.terminal.manager import BackgroundCommandManager


logger = logging.getLogger(__name__)


def _context_tool_output_token_limit(context: Any) -> int | None:
    if context is None:
        return None
    cfg = (
        getattr(getattr(context, "model_execution", None), "config", None)
        or getattr(getattr(getattr(context, "run_context", None), "model_execution", None), "config", None)
        or getattr(context, "config", None)
    )
    limit = getattr(cfg, "tool_output_token_limit", None)
    if isinstance(limit, int) and not isinstance(limit, bool) and limit >= 1:
        return limit
    return None


def unified_exec_response_text(payload: dict[str, Any]) -> str:
    """Render the native exec/write_stdin response from its captured result.

    codex-rs tools/context.rs:ExecCommandToolOutput.response_header shares this
    contract for both tools; a live session and an exit code remain optional.
    """
    sections: list[str] = []
    if chunk_id := payload.get("chunk_id"):
        sections.append(f"Chunk ID: {chunk_id}")
    sections.append(f"Wall time: {payload['wall_time_seconds']:.4f} seconds")
    if payload.get("exit_code") is not None:
        sections.append(f"Process exited with code {payload['exit_code']}")
    if payload.get("session_id") is not None:
        sections.append(f"Process running with session ID {payload['session_id']}")
    if payload.get("original_token_count") is not None:
        sections.append(f"Original token count: {payload['original_token_count']}")
    sections.append("Output:")
    return "\n".join(sections) + "\n" + payload["output"]


def _native_exec_output_projections(
    payload: dict[str, Any],
    context: Any,
    max_output_tokens: int | None,
    *,
    omitted_bytes: int = 0,
) -> tuple[dict[str, Any], dict[str, Any], str]:
    """Project one captured stream as ExecCommandToolOutput does in source."""
    import math

    from backend.mcp.result_projection import _truncate_text

    raw = payload["output"]
    execution = getattr(context, "model_execution", None)
    model = getattr(execution, "model_info", None)
    settings = getattr(getattr(execution, "config", None), "llm", None)
    policy = (
        getattr(model, "truncation_policy", None)
        if model is not None
        else getattr(settings, "truncation_policy", None)
    ) or {"mode": "bytes", "limit": 10000}
    mode, limit = policy["mode"], policy["limit"]
    requested = (
        max_output_tokens
        if max_output_tokens is not None
        else DEFAULT_MAX_OUTPUT_TOKENS
    )
    if requested * 4 < (limit * 4 if mode == "tokens" else limit):
        mode, limit = "tokens", requested

    def render(output_mode: str, output_limit: int) -> str:
        budget = output_limit * 4 if output_mode == "tokens" else output_limit
        if omitted_bytes:
            marker = f"... {omitted_bytes} bytes omitted ..."
            truncated = _truncate_text(raw, output_mode, output_limit)
            notice = "" if marker in truncated else marker + "\n"
            if len(raw.encode("utf-8")) <= budget:
                return notice + truncated
            original_tokens = payload.get("original_token_count")
            if original_tokens is None:
                original_tokens = approx_token_count(raw)
            return f"Warning: truncated output (original token count: {original_tokens})\n{notice}\n{truncated}"
        if len(raw.encode("utf-8")) <= budget:
            return raw
        lines = raw.count("\n") + int(bool(raw) and not raw.endswith("\n"))
        return (
            f"Warning: truncated output (original token count: {approx_token_count(raw)})\n"
            f"Total output lines: {lines}\n\n"
            + _truncate_text(raw, output_mode, output_limit)
        )

    hook_output = render(mode, limit)
    model_payload = dict(payload)
    header_bytes = len(
        unified_exec_response_text({**payload, "output": ""}).encode("utf-8")
    )
    policy_bytes = math.ceil(policy["limit"] * 1.2) * (
        4 if policy["mode"] == "tokens" else 1
    )
    output_budget = max(0, policy_bytes - header_bytes)
    model_output = hook_output
    while len(model_output.encode("utf-8")) > output_budget and limit > 0:
        excess = len(model_output.encode("utf-8")) - output_budget
        limit = max(0, limit - (math.ceil(excess / 4) if mode == "tokens" else excess))
        model_output = render(mode, limit)
    model_payload["output"] = model_output
    code_payload = dict(payload)
    code_payload["output"] = (
        raw if max_output_tokens is None else render("tokens", max_output_tokens)
    )
    return model_payload, code_payload, hook_output


def _native_exec_background_result(
    manager, command, chunk, *, wall_time_seconds: float, max_output_tokens: int | None
) -> ToolResult:
    """Retain one owned collection before the source's model/hook/code projections."""
    from backend.terminal.manager import UNIFIED_EXEC_PENDING_MAX_BYTES

    total_bytes = chunk.raw_bytes
    omitted_bytes = 0
    raw_text = chunk.text
    file_collected = False
    # The manager's consumed cursor freezes this collection. Read its immutable
    # file range under that receipt, with the same byte cap as HeadTailBuffer.
    if chunk.output_path and chunk.end_cursor is not None:
        try:
            with Path(chunk.output_path).open("rb") as stream:
                start = max(0, chunk.end_cursor - total_bytes)
                stream.seek(start)
                if total_bytes <= UNIFIED_EXEC_PENDING_MAX_BYTES:
                    raw_text = stream.read(total_bytes).decode(
                        "utf-8", errors="replace"
                    )
                else:
                    head_budget = UNIFIED_EXEC_PENDING_MAX_BYTES // 2
                    tail_budget = UNIFIED_EXEC_PENDING_MAX_BYTES - head_budget
                    head = stream.read(head_budget)
                    stream.seek(chunk.end_cursor - tail_budget)
                    tail = stream.read(tail_budget)
                    omitted_bytes = total_bytes - len(head) - len(tail)
                    marker = f"\n... {omitted_bytes} bytes omitted ...\n".encode()
                    raw_text = (head + marker + tail).decode("utf-8", errors="replace")
                file_collected = True
        except OSError:
            # In-memory collections carry the manager's retained head/tail and
            # the original byte count; neither projection can recover a middle.
            raw_text = chunk.text
    if not file_collected:
        legacy_marker = (
            f"\n[{chunk.omitted_bytes} bytes omitted; full output retained]\n"
        )
        parts = raw_text.split(legacy_marker, 1) if chunk.omitted_bytes else [raw_text]
        retained = "".join(parts).encode("utf-8")
        if len(retained) > UNIFIED_EXEC_PENDING_MAX_BYTES or chunk.omitted_bytes:
            half = UNIFIED_EXEC_PENDING_MAX_BYTES // 2
            head, tail = (
                retained[:half],
                retained[-(UNIFIED_EXEC_PENDING_MAX_BYTES - half) :],
            )
            omitted_bytes = max(0, total_bytes - len(head) - len(tail))
            raw_text = (
                head + f"\n... {omitted_bytes} bytes omitted ...\n".encode() + tail
            ).decode("utf-8", errors="replace")
    payload = {
        "chunk_id": uuid.uuid4().hex[:6],
        "wall_time_seconds": wall_time_seconds,
        "original_token_count": (total_bytes + 3) // 4,
        "output": raw_text,
    }
    session_state = manager.refresh_unified_exec_session(
        command, conversation_id=command.conversation_id
    )
    if session_state == "unknown":
        message = f"Unknown process id {command.unified_session_id}"
        return ToolResult(content=message, is_error=True, status="failed", native_tool_output=message)
    if session_state == "alive":
        payload["session_id"] = command.unified_session_id
    if command.exit_code is not None and session_state == "exited":
        payload["exit_code"] = command.exit_code
    execution_error = (
        command._lifecycle().error.get("message", "")
        if command.status == "failed" and not command.command_completed
        else ""
    )
    status = (
        "timeout"
        if command._lifecycle().error.get("kind") == "timeout"
        else "cancelled"
        if command.status == "cancelled"
        else "failed"
        if execution_error
        else "success"
    )
    cleanup_receipt = (
        {
            "resource_kind": "command",
            "resource_id": command.command_id,
            "reason": command.cleanup_reason,
            "requested": True,
            "acknowledged": True,
            "completed": False,
            "pending": 1,
        }
        if command.cleanup_pending
        else {}
    )
    return ToolResult(
        content=raw_text,
        is_error=bool(execution_error),
        status=status,
        result_kind="command",
        cleanup_receipt=cleanup_receipt,
        display_summary=f"Command running: {command.command_id}"
        if command.status == "running"
        else f"Exit code: {command.exit_code}",
        runtime_metadata={
            "command_id": command.command_id,
            "session_id": command.unified_session_id,
            "process_status": command.status,
            "exit_code": command.exit_code,
            "stdout_preview": raw_text,
            "stderr_preview": "",
            "execution_error": execution_error,
            "network_policy_decisions": list(command.network_audit),
            "command_completed": command.command_completed,
            "unified_exec_output": payload,
            "unified_exec_raw_output": payload,
            "unified_exec_max_output_tokens": max_output_tokens,
            "unified_exec_omitted_bytes": omitted_bytes,
            "terminal_hook": manager.terminal_hook_payload(
                command.command_id,
                conversation_id=command.conversation_id,
                output=raw_text,
            ),
        },
    )


def _command_timeout(args, context):
    if context_unified_exec_enabled(context):
        return _coerce_timeout(args.get("timeout"))
    milliseconds = args.get("timeout_ms", 10_000)
    if type(milliseconds) is not int or not 0 <= milliseconds <= 2**64 - 1:
        raise ValueError("timeout_ms must be a non-negative integer in the unsigned 64-bit range")
    # The process runners use zero for an unbounded lifetime. Source's zero
    # completion timeout instead terminates immediately after startup.
    return max(milliseconds / 1000, 0.000001)


async def _resolve_shell_snapshot_for_command(
    context: Any,
    workspace: Path | None,
    *,
    shell: str | None = None,
) -> Path | None:
    """Capture or reuse a session POSIX shell snapshot when opt-in enabled."""
    if sys.platform == "win32":
        return None
    turn_env = getattr(context, "turn_environment", None) if context is not None else None
    if turn_env is not None and getattr(turn_env, "is_remote", False):
        return None
    from backend.config import load_config
    from backend.tools.shell_snapshot import (
        _SAFE_SESSION_ID_RE,
        capture_shell_snapshot,
    )

    cfg = (
        getattr(getattr(context, "model_execution", None), "config", None)
        or getattr(getattr(getattr(context, "run_context", None), "model_execution", None), "config", None)
        or getattr(context, "config", None)
        or getattr(getattr(context, "run_context", None), "config", None)
    )
    if cfg is None:
        cfg = load_config(cwd=workspace)
    if not getattr(cfg, "enable_shell_snapshot", False):
        return None
    if not command_login_allowed(workspace):
        return None

    shell_name = Path(shell or os.environ.get("SHELL") or "").stem.lower()
    if shell_name not in {"bash", "zsh", "sh"}:
        shell_name = "zsh" if sys.platform == "darwin" else "bash"
    program = shell if shell and Path(shell).is_file() else f"/bin/{shell_name}"
    if not Path(program).is_file():
        return None
    session_id = str(getattr(context, "command_scope_id", "") or getattr(context, "conversation_id", "") or "default")
    safe_session = _SAFE_SESSION_ID_RE.sub("_", session_id).strip("._") or "session"
    import hashlib
    import json
    from backend.runtime_env import ShellEnvironmentPolicy

    raw_env_policy = getattr(getattr(turn_env, "config", None), "shell_environment_policy", None)
    if raw_env_policy is None:
        config_stack = getattr(cfg, "config_layer_stack", None)
        effective_fn = getattr(config_stack, "effective_config", None)
        if callable(effective_fn):
            try:
                effective = effective_fn()
            except Exception:
                effective = None
            if isinstance(effective, dict):
                raw_env_policy = effective.get("shell_environment_policy")
    if raw_env_policy is None:
        raw_env_policy = getattr(cfg, "shell_environment_policy", None)
    env_policy = (
        ShellEnvironmentPolicy.from_mapping(raw_env_policy)
        if raw_env_policy is not None
        else None
    )
    policy_fingerprint_payload = json.dumps(
        {
            "cwd": str(workspace or ""),
            "policy": (
                {
                    "inherit": env_policy.inherit,
                    "ignore_default_excludes": env_policy.ignore_default_excludes,
                    "exclude": list(env_policy.exclude),
                    "include_only": list(env_policy.include_only),
                    "set_values": sorted(env_policy.set_values.items()),
                    "use_profile": env_policy.use_profile,
                }
                if env_policy is not None
                else None
            ),
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    fp = hashlib.sha256(policy_fingerprint_payload.encode("utf-8")).hexdigest()[:12]
    scoped_session_id = f"{safe_session}_{fp}"
    snapshot_dir = Path(tempfile.gettempdir()) / "minicode_shell_snapshots"
    existing = snapshot_dir / f"{scoped_session_id}_{shell_name}.sh"
    if existing.is_file():
        return existing
    return await capture_shell_snapshot(
        program,
        shell_name,
        snapshot_dir=snapshot_dir,
        session_id=scoped_session_id,
        cwd=workspace,
        env_policy=env_policy,
    )


async def _apply_shell_snapshot_to_argv(
    argv: list[str],
    context: Any,
    workspace: Path | None,
) -> list[str]:
    """Wrap a frozen local POSIX login-shell argv with a captured shell snapshot when opt-in enabled."""
    if len(argv) != 3 or argv[1] != "-lc":
        return argv
    shell_kind = Path(argv[0]).stem.lower()
    if shell_kind not in {"bash", "zsh", "sh"}:
        return argv
    snapshot_path = await _resolve_shell_snapshot_for_command(context, workspace, shell=argv[0])
    if snapshot_path is None or not Path(snapshot_path).is_file():
        return argv
    from backend.tools.shell_snapshot import wrap_command_with_shell_snapshot

    return [argv[0], "-c", wrap_command_with_shell_snapshot(argv[2], snapshot_path, shell_kind=shell_kind)]


def _with_network_approval_context(policy, context):
    from backend.permissions.environment_command import EnvironmentCommandPolicy

    if not isinstance(policy, EnvironmentCommandPolicy) or policy.network_policy is None:
        return policy

    def register(execution_id, cancel_execution, apply_amendment):
        async def persist_amendment(*, host, approved_host, protocol, action, reason, on_policy_applied):
            runtime = policy.network_policy.runtime
            normalized = await to_thread_cancel_safe(runtime.invoke_sync, "network/normalizeHost", {"host": host})
            approved = await to_thread_cancel_safe(runtime.invoke_sync, "network/normalizeHost", {"host": approved_host})
            if normalized["host"] != approved["host"]:
                raise ValueError("Network policy amendment does not match the reviewed host")
            await apply_amendment(host=host, protocol=protocol, action=action)
            on_policy_applied()
            await context.run_context.exec_policy_owner.persist_network_amendment(runtime,
                host=host, protocol=protocol, action=action)

        return context.run_context.network_approval_service.register(context.final_tool_request, context,
            execution_id=execution_id, cancel_execution=cancel_execution, persist_amendment=persist_amendment)

    return replace(policy, network_approval_factory=register)


def _rebase_intercepted_patch_for_context(
    patch_text: str,
    *,
    cd_dir: str | None,
    effective_cwd: str,
    context: ToolExecutionContext | None,
) -> str:
    """Rebase intercepted shell apply_patch paths against cwd + optional cd_dir
    WITHOUT ever modifying ``context.workspace_root``.
    """
    from backend.tools.apply_patch_parser import rebase_patch_paths

    from backend.workspace.executor_service import uses_executor_io

    scope = (
        getattr(context, "environment_scope", None)
        or (
            context.permission.environment_scope
            if getattr(context, "permission", None) is not None
            else None
        )
    )
    if uses_executor_io(context):
        if scope is None:
            return patch_text
        from backend.workspace.executor_paths import ExecutorPath

        base_path = scope.resolve_path(effective_cwd or scope.cwd_uri)
        if cd_dir:
            base_path = ExecutorPath.resolve(
                cd_dir,
                cwd_uri=base_path.uri,
                platform_os=scope.platform_os,
                user_home_uri=scope.user_home_uri,
            )

        def _resolve_remote(raw_path: str) -> str:
            target = ExecutorPath.resolve(
                raw_path,
                cwd_uri=base_path.uri,
                platform_os=scope.platform_os,
                user_home_uri=scope.user_home_uri,
            )
            return target.uri

        return rebase_patch_paths(patch_text, _resolve_remote)

    workspace_root = (
        Path(context.workspace_root).expanduser().resolve(strict=False)
        if context is not None and context.workspace_root is not None
        else None
    )
    base_dir = Path(effective_cwd).expanduser()
    if not base_dir.is_absolute():
        base_dir = ((workspace_root / base_dir) if workspace_root is not None else base_dir).resolve(strict=False)
    else:
        base_dir = base_dir.resolve(strict=False)
    if cd_dir:
        cd_path = Path(cd_dir).expanduser()
        base_dir = (cd_path if cd_path.is_absolute() else (base_dir / cd_path)).resolve(strict=False)

    def _resolve_local(raw_path: str) -> str:
        candidate = Path(raw_path).expanduser()
        resolved = (candidate if candidate.is_absolute() else (base_dir / candidate)).resolve(strict=False)
        if workspace_root is not None:
            try:
                return str(resolved.relative_to(workspace_root))
            except ValueError:
                return str(resolved)
        return str(resolved)

    return rebase_patch_paths(patch_text, _resolve_local)


class RunCommandTool(BaseTool):
    """Execute shell commands."""

    requires_execution_environment = True

    name = "run_command"
    result_kind = "command"
    activity_kind = "commandExecution"
    display_label = "Run"
    description = (
        "Execute shell commands for builds, installs, git, processes, scripts, package managers, and system operations. "
        "Do not use for file create/edit/read/search/list when dedicated workspace tools fit. "
        "For long-running servers or watchers, set run_in_background. "
        "Never skip hooks or run destructive git commands unless the user explicitly requests it."
    )
    permission = PermissionLevel.CONFIRM

    def is_capability_available(self, context=None) -> bool:
        return True
    # Pi-style tail truncation and durable full-output persistence are handled
    # by this tool, so the generic result layer must not truncate it again.
    max_result_chars = None
    mutates_workspace = True
    mutates_external_state = True  # shells can write files, commit, install, send
    # Worst-case schema/runtime metadata. Concrete calls are classified by
    # get_side_effect_kind below.
    side_effect_kind = TOOL_SIDE_EFFECT_EXTERNAL
    streams_output = True
    timeout_seconds = None
    workspace_path_fields = ("cwd",)

    def resolve_timeout(self, args: dict[str, Any]) -> float | None:
        """The process owner enforces timeout; the tool waits by yield/deadline."""
        # A second tool timer can cancel the wait before the process owner has
        # recorded timeout/cleanup. SandboxRunner still bounds legacy calls.
        return None

    def model_description(self, *, windows: bool | None = None) -> str:
        return _model_shell_description(windows=windows) + (
            " Managed commands wait up to yield_time_ms (default 10000 ms), then return a live command id. "
            "A running result is not an exit: use monitor with that id to wait/read output/send stdin/cancel. "
            "Continue independent work while it runs, but wait for completion before work that depends on its effects. "
            "Use next_cursor for remaining captured output, or end_cursor to follow future output. Do not restart a command just because it yielded."
            " Set max_chars to control the returned output length; the initial view keeps both the beginning and end. "
            "The entire command output is retained, even when the preview is short. "
            " Run tests directly: shell pipes to tail/grep can discard failures and replace the test exit code. "
            "Use monitor with cursor=0 to reread captured output instead of rerunning tests to change the display."
        )

    def model_description_for_policy(self, policy) -> str:
        if not policy.unified_exec_enabled:
            return ("Runs a command to completion and returns its output. The process is terminated on timeout or cancellation and cannot be resumed. "
                + _model_shell_description(windows=policy.windows_shell_guidance))
        return self.model_description(windows=policy.windows_shell_guidance)

    def model_schema_for_policy(self, policy) -> ToolSchema:
        schema = super().model_schema_for_policy(policy)
        properties = {**schema.parameters["properties"]}
        if policy.environment_count is not None:
            properties["command"] = {**properties["command"], "description": "Shell command in the selected execution environment's shell syntax."}
        if policy.environment_login_parameter is False:
            properties.pop("login", None)
        if not policy.unified_exec_tty_enabled:
            properties.pop("tty", None)
        if not policy.unified_exec_enabled:
            for name in ("tty", "yield_time_ms", "run_in_background", "timeout", "description"):
                properties.pop(name, None)
            properties["timeout_ms"] = {"type": "number",
                "description": "Maximum command runtime. Defaults to 10000 ms."}
            properties["max_chars"] = {**properties["max_chars"],
                "description": f"Output preview character budget, default {TASK_OUTPUT_DEFAULT_CHARS}. Full output is retained when the preview is truncated."}
        return replace(schema, description=self.model_description_for_policy(policy),
            parameters={**schema.parameters, "properties": properties})

    def model_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.model_description(),
            parameters={
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "Shell command in the host's shell syntax (PowerShell on Windows)."},
                    "shell": {"type": "string", "description": "Shell binary to launch. Defaults to the user's default shell."},
                    "login": {"type": "boolean", "description": "True uses shell startup profiles; false disables them. Defaults to true when allowed by config."},
                    "tty": {"type": "boolean", "description": "True allocates a PTY for the command; false or omitted uses plain pipes."},
                    "max_chars": {
                        "type": "integer", "minimum": 1, "maximum": TASK_OUTPUT_MAX_CHARS,
                        "description": f"Output preview character budget, default {TASK_OUTPUT_DEFAULT_CHARS}. Preserves the beginning and end; full output remains readable with monitor. Use this instead of shell tail/grep filters.",
                    },
                    "max_output_tokens": {
                        "type": "number",
                        "description": f"Output token budget. Defaults to {DEFAULT_MAX_OUTPUT_TOKENS} tokens; larger requests may be capped by policy.",
                    },
                    "yield_time_ms": {
                        "type": "integer", "minimum": 0, "maximum": MAX_COMMAND_YIELD_MS,
                        "description": "How long to wait before returning a live command id (default 10000 ms). Continue with monitor; this does not stop the process.",
                    },
                    "cwd": {"type": "string", "description": "Working directory; defaults to the active workspace."},
                    "env": {
                        "type": "object",
                        "additionalProperties": {"type": "string"},
                        "description": "Non-secret environment variables injected into the command process.",
                    },
                    "run_in_background": {
                        "type": "boolean",
                        "description": (
                            "Run under a persistent background command id; use for servers, watchers, "
                            "and long-lived processes. Inspect or stop only that owned process tree with "
                            "monitor(action='status'|'write_stdin'|'cancel', command_id=...)."
                        ),
                    },
                    "timeout": {
                        "type": "number",
                        "exclusiveMinimum": 0,
                        "maximum": MAX_TIMEOUT_SECONDS,
                        "description": "Optional runtime limit for non-background commands, in seconds (max 600). Explicit background mode detaches this limit; yield_time_ms only limits waiting.",
                    },
                    "description": {
                        "type": "string",
                        "description": "Short label for a background command.",
                    },
                    "sandbox_permissions": {"type": "string", "enum": ["use_default", "require_escalated", "with_additional_permissions"],
                        "description": "Use the configured sandbox, request escalation, or request sandboxed additional permissions for this command."},
                    "additional_permissions": {"type": "object", "description": "Specific network or file_system permissions requested for this command when sandbox_permissions is with_additional_permissions."},
                    "justification": {
                        "type": "string",
                        "description": "Concise reason the sandbox cannot perform this command, shown in the approval request.",
                    },
                    "prefix_rule": {"type": "array", "items": {"type": "string"},
                        "description": "Reusable command-token prefix proposed for approval. The host verifies it against every parsed command."},
                },
                "required": ["command"],
            },
            output_schema=UNIFIED_EXEC_OUTPUT_SCHEMA,
        )

    def streamed_input_preview(
        self,
        args: dict[str, Any],
        context: Any | None = None,
        prior: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return {
            key: args[key]
            for key in ("command", "cwd", "description")
            if key in args and isinstance(args[key], str)
        }

    def is_read_only(self, args: dict[str, Any] | None = None) -> bool:
        return False

    def get_side_effect_kind(self, args: dict[str, Any] | None = None) -> str:
        return TOOL_SIDE_EFFECT_EXTERNAL

    def is_idempotent(self, args: dict[str, Any] | None = None) -> bool:
        return False

    def check_permission(self, args=None, context=None):
        """The final native requirement owns shell approval routing."""
        command = str((args or {}).get("command") or (args or {}).get("cmd") or "")
        if command:
            from backend.tools.apply_patch_parser import ApplyPatchError, extract_intercepted_apply_patch

            try:
                intercepted = extract_intercepted_apply_patch(command)
            except ApplyPatchError:
                intercepted = None
            if intercepted is not None:
                if context is not None and context.mode == "plan":
                    return PermissionLevel.ALWAYS_DENY
                patch_text, cd_dir = intercepted
                if context is not None:
                    rebased = _rebase_intercepted_patch_for_context(
                        patch_text,
                        cd_dir=cd_dir,
                        effective_cwd=str(
                            context.captured_exec_policy.command.cwd
                            if getattr(context, "captured_exec_policy", None) is not None
                            else ((args or {}).get("cwd") or (args or {}).get("workdir") or context.workspace_root or ".")
                        ),
                        context=context,
                    )
                    from backend.tools.apply_patch import ApplyPatchTool

                    patch_tool = ApplyPatchTool()
                    patch_level = patch_tool.check_permission({"patch": rebased}, context=context)
                    if patch_level is not None:
                        return patch_level
                    if context.mode not in {"bypass", "auto", "accept_edits"} and context.approval_policy != "never":
                        return PermissionLevel.DIFF_REVIEW
                    if context.strict_auto_review:
                        return PermissionLevel.CONFIRM
        native = context.captured_exec_policy if context is not None else None
        if native is not None:
            return {
                "skip": PermissionLevel.AUTO,
                "needs_approval": PermissionLevel.CONFIRM,
                "needs_human_approval": PermissionLevel.CONFIRM,
                "forbidden": PermissionLevel.ALWAYS_DENY,
            }[native.kind]
        return None

    def __init__(
        self,
        artifact_store: ArtifactStore,
        background_manager: BackgroundCommandManager | None = None,
    ) -> None:
        self._artifact_store = artifact_store
        self._background_manager = background_manager

    def _resolve_background_manager(self, context: ToolExecutionContext | None) -> BackgroundCommandManager | None:
        context_manager = getattr(context, "background_manager", None) if context else None
        return context_manager or self._background_manager

    def get_schema(self) -> ToolSchema:
        """Host-facing alias retained for direct callers; the model never sees it."""
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "command": {
                        "type": "string",
                        "description": "Shell command to execute.",
                    },
                    "shell": {"type": "string", "description": "Shell binary to launch. Defaults to the user's default shell."},
                    "login": {"type": "boolean", "description": "True loads shell startup profiles; false disables them."},
                    "tty": {"type": "boolean", "description": "True allocates a PTY; false or omitted uses plain pipes."},
                    "yield_time_ms": {
                        "type": "integer", "minimum": 0, "maximum": MAX_COMMAND_YIELD_MS,
                        "description": "Wait up to this many milliseconds, then return the owned command id if it is still running. Default 10000; use monitor to continue.",
                    },
                    "max_chars": {
                        "type": "integer", "minimum": 1, "maximum": TASK_OUTPUT_MAX_CHARS,
                        "description": f"Output preview character budget, default {TASK_OUTPUT_DEFAULT_CHARS}. Full output is retained; this does not change the command or exit code.",
                    },
                    "max_output_tokens": {
                        "type": "number",
                        "description": f"Output token budget. Defaults to {DEFAULT_MAX_OUTPUT_TOKENS} tokens; larger requests may be capped by policy.",
                    },
                    "cwd": {
                        "type": "string",
                        "description": "Working directory. Defaults to the active workspace root.",
                    },
                    "env": {
                        "type": "object",
                        "additionalProperties": {"type": "string"},
                        "description": "Non-secret environment variables injected into the command process. Prefer this over inline shell assignments.",
                    },
                    "timeout": {
                        "type": "number",
                        "exclusiveMinimum": 0,
                        "maximum": MAX_TIMEOUT_SECONDS,
                        "description": "Optional runtime limit for non-background commands, in seconds (max 600). Explicit background mode detaches this limit; yield_time_ms only limits waiting.",
                    },
                    "run_in_background": {
                        "type": "boolean",
                        "description": (
                            "Run under a persistent command id; use for dev servers, watchers, or background "
                            "services. Inspect or stop only that owned process tree with "
                            "monitor(action='status'|'write_stdin'|'cancel', command_id=...)."
                        ),
                    },
                    "description": {
                        "type": "string",
                        "description": "Optional label for the background command.",
                    },
                    "sandbox_permissions": {"type": "string", "enum": ["use_default", "require_escalated", "with_additional_permissions"],
                        "description": "Use the configured sandbox, request escalation, or request sandboxed additional permissions."},
                    "additional_permissions": {"type": "object", "description": "Requested network and file_system permissions for this command."},
                    "prefix_rule": {"type": "array", "items": {"type": "string"}, "description": "Proposed reusable command-token approval prefix."},
                    "justification": {
                        "type": "string",
                        "description": "Concise reason shown to the user when sandbox_permissions is require_escalated.",
                    },
                },
                "required": ["command"],
            },
            output_schema=UNIFIED_EXEC_OUTPUT_SCHEMA,
        )

    def get_execution_schema(self) -> ToolSchema:
        schema = self.model_schema()
        return replace(schema, parameters={**schema.parameters, "properties": {
            **schema.parameters["properties"], "timeout_ms": {"type": "number"}}})

    def get_spec(self):
        from backend.tools.contracts import ToolSpec

        return ToolSpec(
            name=self.name,
            capability="shell.execute",
            toolset="default",
            exposure="core",
            required_args=("command",),
        )

    def capture_exec_policy(self, request, context: ToolExecutionContext, permission):
        from backend.permissions.exec_policy import FrozenExecCommand
        from backend.runtime_env import powershell_script
        args = request.argument_values()
        raw_command = str(args.get("command") if "command" in args else args.get("cmd") or "")
        raw_cwd = args.get("cwd") if "cwd" in args else args.get("workdir")
        if bool(args.get("tty", False)) and not context_unified_exec_tty_enabled(context):
            raise ValueError("TTY execution is disabled by config; omit `tty` or set it to false.")
        captured_context = replace(context, permission=permission)
        env, error = _validated_env(args.get("env"))
        if error:
            raise ValueError(error)
        if context_unified_exec_enabled(context):
            from backend.terminal.manager import apply_unified_exec_env

            env = apply_unified_exec_env(env)
        timeout = _command_timeout(args, context)
        environment = context.turn_environment
        if environment is not None:
            from backend.permissions.environment_command import EnvironmentCommandPolicy
            from backend.workspace.executor_paths import ExecutorPath

            scope = permission.environment_scope
            cwd_path = scope.resolve_path(raw_cwd or scope.cwd_uri)
            roots = tuple(ExecutorPath.parse(root, platform_os=scope.platform_os) for root in scope.workspace_root_uris)
            from backend.tools.command_support import apply_optional_credential_masking

            masked_env = (
                dict(env)
                if getattr(environment, "is_remote", False)
                else apply_optional_credential_masking(dict(env), environment.config)
            )
            policy = EnvironmentCommandPolicy(replace(scope, cwd_uri=cwd_path.uri), environment,
                environment.config.shell_environment_policy, masked_env, timeout, permission.allow_unsandboxed_commands)
        else:
            cwd = self._resolve_cwd(raw_cwd, context, allow_workspace_escape=True)
            workspace = Path(context.workspace_root).resolve()
            cwd_path, roots = Path(cwd), (workspace,)
            policy = _workspace_sandbox_policy(workspace, captured_context, timeout=timeout, env_overrides=env)
        policy = sandbox_policy_with_grants(policy, captured_context)
        from backend.permissions.approval_policy import rejected_approval_reason
        from backend.permissions.grants import normalize_permission_profile, intersect_permission_profiles
        raw_requested_mode = args.get("sandbox_permissions")
        # Match `codex-rs/core/src/tools/handlers/mod.rs:99-110`:
        # explicit JSON null maps to `None` -> `use_default`, and `justification`
        # requires an explicit `sandbox_permissions`.
        if args.get("justification") is not None and raw_requested_mode is None:
            raise ValueError(
                '`justification` requires an explicit `sandbox_permissions`; '
                'use `sandbox_permissions: "require_escalated"` for unsandboxed execution, '
                'or omit `justification`.'
            )
        requested_mode = "use_default" if raw_requested_mode is None else raw_requested_mode
        requested_profile = args.get("additional_permissions")
        wanted = (normalize_permission_profile(
            requested_profile, cwd=cwd_path, workspace_roots=roots,
            user_home_uri=policy.scope.user_home_uri if environment is not None else None,
        ) if requested_profile is not None else None)
        granted = current_granted_permissions(captured_context)
        preapproved = (wanted is not None and granted is not None and intersect_permission_profiles(granted, wanted,
            cwd=cwd_path, workspace_roots=roots,
            **({
                "temporary_directories": (
                    None
                    if policy.scope.temporary_directory_uris is None
                    else tuple(ExecutorPath.parse(path, platform_os=policy.scope.platform_os) for path in policy.scope.temporary_directory_uris)
                ),
                "user_home_uri": policy.scope.user_home_uri,
            } if environment is not None else {})) == wanted)
        sandbox_permissions = "use_default" if requested_mode == "with_additional_permissions" and preapproved else requested_mode
        if sandbox_permissions != "use_default" and not preapproved and rejected_approval_reason(permission, "sandbox_approval") is not None:
            raise ValueError(f"approval policy is {permission.approval_policy}; reject command — you cannot ask for escalated permissions if the approval policy is {permission.approval_policy}")
        if (not preapproved and not context.model_execution.config.feature_flags.enabled("exec_permission_approvals", default=False)
                and (requested_mode == "with_additional_permissions" or requested_profile is not None)):
            raise ValueError("additional permissions are disabled; enable `features.exec_permission_approvals` before using `with_additional_permissions`")
        if requested_mode == "with_additional_permissions":
            if not preapproved and permission.approval_policy != "on-request":
                raise ValueError(f"approval policy is {permission.approval_policy}; reject command — you cannot request additional permissions unless the approval policy is OnRequest")
            if wanted is None:
                raise ValueError("missing `additional_permissions`; provide at least one of `network` or `file_system` when using `with_additional_permissions`")
            if wanted.is_empty:
                raise ValueError("`additional_permissions` must include at least one requested permission in `network` or `file_system`")
            policy = policy.with_additional_permissions(wanted)
        elif requested_profile is not None:
            raise ValueError("`additional_permissions` requires `sandbox_permissions` set to `with_additional_permissions`")
        if environment is not None and context.run_context.network_step is not None:
            network_policy = context.run_context.network_step.policy_for(environment)
            policy = replace(policy, network_policy=network_policy.for_scope(policy.scope) if network_policy is not None else None)
        if environment is not None and environment.is_remote:
            from backend.permissions.environment_command import executor_shell_argv

            raw = executor_shell_argv(environment, raw_command, shell=args.get("shell"), login=args.get("login"),
                fallback_shell=(context.run_context.capture_user_shell()
                    if environment.shell is None and args.get("shell") is None else context.run_context.user_shell))
        else:
            raw = command_shell_argv(raw_command, shell=args.get("shell"), login=args.get("login"),
                allow_login_shell=environment.config.allow_login_shell if environment is not None else context.run_context.exec_policy_owner.allow_login_shell,
                native_windows_sandbox=sys.platform == "win32" and not policy.disable_os_sandbox,
                wrap_powershell=False)
        argv = list(raw)
        import ntpath
        if ntpath.splitext(ntpath.basename(raw[0]))[0].lower() in {"pwsh", "powershell"}:
            argv[-1] = powershell_script(raw[-1])
        configured_shell = (
            str(environment.shell["path"])
            if environment is not None and isinstance(environment.shell, dict) and environment.shell.get("path")
            else str(context.run_context.capture_user_shell()["path"])
        )
        capture = FrozenExecCommand.capture(request, argv=argv, policy_argv=raw, cwd=cwd_path,
            configured_shell=configured_shell, permission=permission, profile=policy.permission_profile,
            resolved_profile=None if environment is not None else policy.resolve(cwd=cwd_path),
            environment_scope=policy.scope if environment is not None else None,
            windows_sandbox_level=(policy.scope.windows_sandbox_level if environment is not None
                else "elevated" if sys.platform == "win32" and not policy.disable_os_sandbox else "disabled"),
            sandbox_permissions=sandbox_permissions,
            prefix_rule=args.get("prefix_rule"), environment_id=context.environment_id, policy=policy,
            additional_permissions_present=(wanted is not None or (not granted.is_empty and requested_mode != "require_escalated")))
        return context.run_context.exec_policy_owner.command_requirement(capture, model=context.model_execution,
            environment_requirements=environment.config.exec_policy if environment is not None else None)

    async def execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        started_monotonic = time.monotonic()
        command = args.get("command") if "command" in args else args.get("cmd", "")
        one_shot = not context_unified_exec_enabled(context)
        if one_shot and getattr(self, "requires_unified_exec", False):
            return self._error_result("This command tool requires UnifiedExec, which is disabled by managed requirements.")
        if bool(args.get("tty", False)) and not context_unified_exec_tty_enabled(context):
            return self._error_result("TTY execution is disabled by config; omit `tty` or set it to false.")
        cwd = args.get("cwd") if "cwd" in args else args.get("workdir")
        env_overrides, env_error = _validated_env(args.get("env"))
        if not one_shot and not env_error:
            from backend.terminal.manager import apply_unified_exec_env

            env_overrides = apply_unified_exec_env(env_overrides)
        run_in_background = not one_shot and _as_bool(args.get("run_in_background", False))
        try:
            timeout = _command_timeout(args, context)
            yield_ms = (
                native_exec_wait_ms(args.get("yield_time_ms", DEFAULT_COMMAND_YIELD_MS))
                if self.name == "exec_command" else command_wait_ms(args.get("yield_time_ms"))
            ) if not one_shot else None
            configured_token_limit = _context_tool_output_token_limit(context)
            max_output_tokens = parse_max_output_tokens(
                args.get("max_output_tokens"),
                default=configured_token_limit,
                cap=configured_token_limit if configured_token_limit is not None else 200_000,
            )
        except ValueError as exc:
            return self._error_result(str(exc))
        if timeout is None and not run_in_background:
            timeout = DEFAULT_TIMEOUT
        escalated = args.get("sandbox_permissions") == "require_escalated"
        description = args.get("description", "")
        shell = args.get("shell")
        login = args.get("login")
        tty = bool(args.get("tty", False)) if not one_shot else False

        if not command:
            return self._error_result("Missing command parameter")
        if env_error:
            return self._error_result(env_error)
        native = context.exec_policy_decision if context is not None else None
        if native is None:
            return self._error_result("The command has no frozen native execution-policy request.")
        if context.authorization_digest != native.command.execution_digest:
            return self._error_result("The command execution identity differs from its approved request.")
        from backend.agent.final_tool_request import canonical_tool_request_digest
        if canonical_tool_request_digest(self.policy_identity, args) != native.command.tool_request_digest:
            return self._error_result("The command arguments differ from the frozen execution request.")
        approved = context.authorization_digest in context.metadata.get("_approved_request_digests", set())
        if native.kind == "forbidden":
            return self._error_result(native.reason)
        if native.kind in {"needs_approval", "needs_human_approval"} and not approved:
            return self._error_result("This captured command requires approval before execution.")
        override = native.first_attempt_override(already_approved=approved)
        escalated = override != "no_override"
        effective_cwd = str(native.command.cwd)
        base_policy = native.command.policy
        if escalated and not base_policy.allow_unsandboxed_commands:
            return self._error_result("Managed sandbox policy does not allow this command to run outside the sandbox.")
        if override == "escalated_sandbox_with_restrictions":
            from backend.agent.tool_orchestrator import verify_remote_escalated_denied_reads_capability

            remote_cap_err = await verify_remote_escalated_denied_reads_capability(context, native)
            if remote_cap_err is not None:
                return self._error_result(remote_cap_err)
        # Codex parity (apply_patch.rs:423-476): transparently intercept direct shell
        # invocations of apply_patch/applypatch while strictly preserving workspace
        # isolation, OS sandbox write boundaries, and file-edit approval policy.
        from backend.tools.apply_patch_parser import ApplyPatchError, extract_intercepted_apply_patch

        try:
            intercepted = extract_intercepted_apply_patch(command)
        except ApplyPatchError as exc:
            return self._error_result(f"apply_patch verification failed: {exc}")
        if intercepted is not None:
            patch_text, cd_dir = intercepted
            reviewed_hashes_map = (
                context.metadata.get("_intercepted_apply_patch_review_hashes")
                if context is not None and isinstance(context.metadata, dict)
                else None
            )
            reviewed_hashes = (
                reviewed_hashes_map.pop(context.authorization_digest, None)
                if isinstance(reviewed_hashes_map, dict) and context is not None and context.authorization_digest
                else None
            )
            if not isinstance(reviewed_hashes, dict) and isinstance(args.get("_expected_hashes"), dict):
                reviewed_hashes = args.get("_expected_hashes")
            explicit_escalation_approved = bool(
                approved
                and escalated
                and native.command.sandbox_permissions == "require_escalated"
            )
            resolved_profile = getattr(native.command, "resolved_profile", None)
            if resolved_profile is None and hasattr(base_policy, "resolve"):
                resolved_profile = base_policy.resolve(cwd=effective_cwd)
            return await self._execute_intercepted_apply_patch(
                patch_text=patch_text,
                cd_dir=cd_dir,
                effective_cwd=effective_cwd,
                base_policy=base_policy,
                resolved_profile=resolved_profile,
                escalated=explicit_escalation_approved,
                preserve_denied_reads=override == "escalated_sandbox_with_restrictions",
                approved=approved,
                expected_hashes=reviewed_hashes if isinstance(reviewed_hashes, dict) else None,
                context=context,
            )
        background_manager = self._resolve_background_manager(context)

        if run_in_background:
            return await self._execute_background(
                command,
                effective_cwd,
                timeout,
                description,
                background_manager,
                context,
                escalated=escalated,
                env_overrides=env_overrides,
                max_output_tokens=max_output_tokens,
                shell=shell, login=login, tty=tty,
                original_tool_args=deepcopy(args),
                started_monotonic=started_monotonic,
            )

        if not one_shot and background_manager is not None and context is not None and context.command_scope_id:
            effective_max_chars = args.get("max_chars")
            if effective_max_chars is None:
                effective_max_chars = (
                    min(max_output_tokens * 4, TASK_OUTPUT_MAX_CHARS)
                    if max_output_tokens is not None
                    else TASK_OUTPUT_DEFAULT_CHARS
                )
            return await self._execute_background(
                command, effective_cwd, timeout if args.get("timeout") is not None else None, description, background_manager, context,
                escalated=escalated, env_overrides=env_overrides, wait_ms=yield_ms,
                max_chars=effective_max_chars,
                max_output_tokens=max_output_tokens,
                shell=shell, login=login, tty=tty,
                original_tool_args=deepcopy(args),
                started_monotonic=started_monotonic,
            )
        if not one_shot and "yield_time_ms" in args:
            return self._error_result("This session has no command manager for yielding a live process. Use the managed desktop session or omit yield_time_ms for a bounded foreground call.")

        return await self._execute_foreground(
            command,
            effective_cwd,
            timeout,
            context,
            escalated=escalated,
            env_overrides=env_overrides,
            max_chars=args.get("max_chars"),
            max_output_tokens=max_output_tokens,
            shell=shell, login=login, tty=tty,
            original_tool_args=args,
            started_monotonic=started_monotonic,
        )

    async def _execute_intercepted_apply_patch(
        self,
        *,
        patch_text: str,
        cd_dir: str | None,
        effective_cwd: str,
        base_policy: Any,
        resolved_profile: Any,
        escalated: bool,
        preserve_denied_reads: bool = False,
        approved: bool,
        expected_hashes: dict[str, str] | None,
        context: ToolExecutionContext | None,
    ) -> ToolResult:
        """Apply an intercepted shell apply_patch strictly inside workspace, OS sandbox, and approval bounds."""
        from backend.permissions.grants import current_granted_permissions, permission_profile_allows_path
        from backend.sandbox.policy import FileSystemAccessMode, SandboxEnforcement
        from backend.tools.apply_patch import ApplyPatchTool
        from backend.tools.apply_patch_parser import ApplyPatchError, patch_target_paths
        from backend.tools.path_resolution import _is_bypass_mode

        if context is not None and getattr(context, "cancel_event", None) is not None and context.cancel_event.is_set():
            raise asyncio.CancelledError

        if context is not None and getattr(context, "permission", None) is not None and context.permission.mode == "plan":
            return self._error_result("apply_patch is not allowed in plan mode.")

        try:
            rebased_patch = _rebase_intercepted_patch_for_context(
                patch_text,
                cd_dir=cd_dir,
                effective_cwd=effective_cwd,
                context=context,
            )
            target_paths = patch_target_paths(rebased_patch)
        except (ApplyPatchError, ValueError) as exc:
            return self._error_result(f"apply_patch verification failed: {exc}")

        # 1. Defense-in-depth approval check: sandboxed command auto-allow must
        # never bypass file-edit approval policy for unsandboxed host patch writes.
        if context is not None and getattr(context, "permission", None) is not None and not approved:
            permission = context.permission
            auto_edit_mode = (
                _is_bypass_mode(context)
                or permission.mode in {"auto", "accept_edits"}
                or permission.approval_policy == "never"
            )
            granted_all = bool(target_paths) and all(
                permission_profile_allows_path(
                    current_granted_permissions(context),
                    raw_path,
                    cwd=context.workspace_root,
                    workspace_root=context.workspace_root,
                    environment_scope=permission.environment_scope,
                    write=True,
                )
                for raw_path in target_paths
            )
            if permission.strict_auto_review or (not auto_edit_mode and not granted_all):
                return self._error_result(
                    "Intercepted apply_patch requires explicit file-edit approval before writing."
                )

        # 2. Enforce OS sandbox writability (read-only / workspace-write / protected metadata)
        # before executing host-side ApplyPatchTool outside the OS sandbox.
        # Only explicitly approved file-edit escalation (`require_escalated` + `approved`)
        # may waive managed writable roots; `bypass_sandbox` / prefix-rule skips never do.
        if not escalated or preserve_denied_reads:
            from backend.permissions.environment_command import EnvironmentCommandPolicy

            if isinstance(base_policy, EnvironmentCommandPolicy):
                scope = base_policy.scope
                if scope.permission_profile.enforcement is SandboxEnforcement.MANAGED:
                    for raw_path in target_paths:
                        access = scope.resolve_access(raw_path)
                        if escalated and preserve_denied_reads:
                            if access is FileSystemAccessMode.NONE:
                                return self._error_result(
                                    f"apply_patch blocked by sandbox policy: '{raw_path}' is denied."
                                )
                        elif access is not FileSystemAccessMode.WRITE:
                            return self._error_result(
                                f"apply_patch blocked by sandbox policy: '{raw_path}' is not writable."
                            )
            else:
                sandbox_resolved = resolved_profile
                if sandbox_resolved is None and hasattr(base_policy, "resolve"):
                    sandbox_resolved = base_policy.resolve(cwd=effective_cwd)
                if (
                    sandbox_resolved is not None
                    and sandbox_resolved.enforcement is SandboxEnforcement.MANAGED
                ):
                    workspace_root = (
                        Path(context.workspace_root).expanduser().resolve(strict=False)
                        if context is not None and context.workspace_root is not None
                        else Path(effective_cwd).expanduser().resolve(strict=False)
                    )
                    for raw_path in target_paths:
                        candidate = Path(raw_path).expanduser()
                        abs_target = (
                            candidate.resolve(strict=False)
                            if candidate.is_absolute()
                            else (workspace_root / candidate).resolve(strict=False)
                        )
                        access = sandbox_resolved.resolve_access(abs_target)
                        if escalated and preserve_denied_reads:
                            if access is FileSystemAccessMode.NONE:
                                return self._error_result(
                                    f"apply_patch blocked by sandbox policy: '{raw_path}' is denied."
                                )
                            continue
                        within_writable = sandbox_resolved.full_disk_write or any(
                            root.is_path_writable(abs_target)
                            for root in sandbox_resolved.writable_roots
                        )
                        if access is not FileSystemAccessMode.WRITE or not within_writable:
                            return self._error_result(
                                f"apply_patch blocked by sandbox policy: '{raw_path}' is not writable."
                            )

        patch_args: dict[str, Any] = {"patch": rebased_patch}
        if isinstance(expected_hashes, dict):
            patch_args["_expected_hashes"] = expected_hashes
        # Keep the ORIGINAL context (never overwrite workspace_root with cd_dir).
        result = await ApplyPatchTool().execute(patch_args, context=context)
        if not result.is_error:
            result.runtime_metadata["intercepted_apply_patch"] = True
        return result

    def _resolve_cwd(
        self,
        cwd: str | None,
        context: ToolExecutionContext | None,
        *,
        allow_workspace_escape: bool = False,
    ) -> str | None:
        if context is not None and context.turn_environment is not None:
            scope = context.permission.environment_scope
            return scope.resolve_path(cwd or scope.cwd_uri).uri
        workspace_root: Path | None = None
        if context and getattr(context, "workspace_root", None):
            workspace_root = Path(context.workspace_root).expanduser().resolve()

        if cwd:
            raw_cwd = str(cwd).strip()
            if not raw_cwd:
                return str(workspace_root) if workspace_root else None
            cwd_path = Path(raw_cwd).expanduser()
            resolved = cwd_path.resolve() if cwd_path.is_absolute() else (
                (workspace_root / cwd_path).resolve() if workspace_root else cwd_path.resolve()
            )
            if workspace_root and not (allow_workspace_escape or _is_bypass_mode(context)):
                try:
                    resolved.relative_to(workspace_root)
                except ValueError as exc:
                    if context is not None and permission_profile_allows_path(
                        current_granted_permissions(context), resolved,
                        cwd=workspace_root, workspace_root=workspace_root,
                    ):
                        return str(resolved)
                    raise ValueError(f"cwd must stay inside workspace: {workspace_root}") from exc
            return str(resolved)

        return str(workspace_root) if workspace_root else None

    async def _execute_background(
        self,
        command: str,
        cwd: str | None,
        timeout: float | None,
        description: str,
        background_manager: BackgroundCommandManager | None,
        context: ToolExecutionContext | None,
        *,
        escalated: bool = False,
        env_overrides: dict[str, str] | None = None,
        wait_ms: int | None = None,
        max_chars: int = TASK_OUTPUT_DEFAULT_CHARS,
        max_output_tokens: int | None = None,
        shell: str | None = None,
        login: bool | None = None,
        tty: bool = False,
        original_tool_args: dict[str, Any] | None = None,
        started_monotonic: float | None = None,
    ) -> ToolResult:
        """Start once under the process owner; wait or hand back its live handle."""
        if background_manager is None:
            return self._error_result(
                "Background command execution is unavailable. Restart the backend session "
                "or run long-lived commands in an external terminal."
            )

        native = context.exec_policy_decision if context is not None else None
        workspace = None if native is not None else (
            Path(context.workspace_root).expanduser().resolve()
            if context is not None and getattr(context, "workspace_root", None)
            else Path(cwd).expanduser().resolve() if cwd else Path.cwd().resolve()
        )
        # Claude Code clears the foreground timeout when a command becomes a
        # background task. The session-owned manager remains responsible for
        # cancellation, process-tree cleanup, output bounds, and completion.
        background_timeout_ms = int(timeout * 1000) if wait_ms is not None and timeout is not None else 0
        if native is not None:
            base_policy = replace(native.command.policy, timeout=timeout if wait_ms is not None and timeout is not None else 0)
        else:
            base_policy = _workspace_sandbox_policy(
                workspace,
                context,
                timeout=timeout if wait_ms is not None and timeout is not None else 0,
                env_overrides=env_overrides,
            )
        baseline_policy = base_policy.escalated_preserving_denied_reads() if native is None and _is_bypass_mode(context) else base_policy
        if native is None:
            base_policy = sandbox_policy_with_grants(base_policy, context)
        policy = (
            base_policy.escalated_preserving_denied_reads()
            if escalated or (native is None and _is_bypass_mode(context))
            else base_policy
        )
        policy = _with_network_approval_context(policy, context)
        from backend.terminal.executor_runner import command_capability

        capability = command_capability(policy, cwd=cwd)
        if not capability.available:
            return self._error_result(
                f"The required sandbox is unavailable, so the background command was not started: {capability.reason}"
            )

        try:
            if native is not None:
                snapshot_workspace = (
                    Path(context.workspace_root).expanduser().resolve()
                    if context is not None and getattr(context, "workspace_root", None)
                    else (
                        Path(cwd).expanduser().resolve()
                        if cwd and not str(cwd).startswith("file:")
                        else None
                    )
                )
                argv = await _apply_shell_snapshot_to_argv(list(native.command.argv), context, snapshot_workspace)
            else:
                snapshot_path = await _resolve_shell_snapshot_for_command(context, workspace, shell=shell)
                argv = command_shell_argv(
                    command, shell=shell, login=login,
                    allow_login_shell=command_login_allowed(workspace),
                    native_windows_sandbox=capability.backend == "windows-elevated-wfp",
                    shell_snapshot_path=snapshot_path,
                )
            background_kwargs: dict[str, Any] = {
                # Preserve the model/user command for UI, persistence, and
                # diagnostics while the manager executes the prepared shell
                # form. Encoded PowerShell must never replace the public text.
                "command": command,
                "argv": argv,
                "tty": tty,
                "cwd": cwd,
                "timeout_ms": background_timeout_ms,
                "description": description or command[:60],
                "sandbox_policy": policy,
            }
            if context is not None:
                from backend.terminal.stdin_authority import TerminalLaunchAuthority

                override = escalated and not _is_bypass_mode(context)
                background_kwargs.update(
                    terminal_authority=TerminalLaunchAuthority.capture(
                        baseline_policy=baseline_policy, effective_policy=policy,
                        launch_permissions="require_escalated" if override and policy.disable_os_sandbox else "use_default",
                        filesystem_escalated=override and not policy.disable_os_sandbox,
                        additional_permissions=current_granted_permissions(context), internal_permissions=None,
                        environment_id=context.environment_id,
                    ),
                    original_tool_call_id=context.tool_call_id,
                    original_tool_args=deepcopy(original_tool_args or {}),
                    elicitations=context.run_context.elicitations if context.run_context is not None else None,
                )
            conversation_id = context.command_scope_id if context is not None else ""
            if conversation_id:
                background_kwargs["conversation_id"] = conversation_id
            context_metadata = getattr(context, "metadata", None)
            if isinstance(context_metadata, dict):
                parent_run_id = str(context_metadata.get("run_id") or "").strip()
                if parent_run_id:
                    background_kwargs["parent_run_id"] = parent_run_id
            context_task_id = str(getattr(context, "task_id", "") or "").strip()
            if context_task_id:
                background_kwargs["task_id"] = context_task_id
            if self.name == "exec_command":
                background_kwargs["native_unified_exec"] = True
            bg_cmd = await background_manager.run_background(
                **background_kwargs,
                **({"backgrounded": False, "stream_callback": getattr(context, "stream_callback", None)}
                   if wait_ms is not None else {}),
            )
            from backend.permissions.environment_command import EnvironmentCommandPolicy

            if isinstance(policy, EnvironmentCommandPolicy):
                await background_manager.wait_for_startup(bg_cmd.command_id, conversation_id=conversation_id)
        except (RuntimeError, ValueError) as exc:
            return self._error_result(str(exc))

        if wait_ms is not None:
            from backend.tools.monitor_tool import MonitorTool

            try:
                # The registry owns cancellation of this tool task. A second
                # token waiter can start cleanup before that cancellation and
                # have the same cleanup interrupted by the registry.
                await background_manager.wait(
                    bg_cmd.command_id, conversation_id=conversation_id, wait_ms=wait_ms,
                    elicitations=context.run_context.elicitations if context.run_context is not None else None,
                )
                await background_manager.detach(bg_cmd.command_id, conversation_id=conversation_id)
            except asyncio.CancelledError:
                await background_manager.detach(bg_cmd.command_id, conversation_id=conversation_id)
                raise
            if self.name == "exec_command":
                from backend.terminal.manager import UNIFIED_EXEC_PENDING_MAX_BYTES

                collected = background_manager.consume_output(bg_cmd.command_id,
                    conversation_id=conversation_id, max_chars=UNIFIED_EXEC_PENDING_MAX_BYTES)
                if collected is None:
                    return self._error_result(f"Unknown process id {bg_cmd.unified_session_id}")
                result = _native_exec_background_result(background_manager, bg_cmd, collected,
                    wall_time_seconds=round(max(0.0, time.monotonic() - started_monotonic), 4)
                        if started_monotonic is not None else 0.0,
                    max_output_tokens=max_output_tokens)
                if bg_cmd.status == "failed" and not bg_cmd.cleanup_pending and bg_cmd.lifecycle.error.get("kind") != "timeout":
                    from backend.agent.tool_orchestrator import (
                        extract_network_policy_decision,
                    )

                    sandbox_active = capability.filesystem_isolated or capability.network_isolated
                    hint = command_sandbox_recovery_hint(bg_cmd.output, bg_cmd.exit_code,
                        sandbox_active=sandbox_active, escalated=escalated,
                        allow_unsandboxed=policy.allow_unsandboxed_commands)
                    net_decision = extract_network_policy_decision(getattr(bg_cmd, "network_audit", ()))
                    if sandbox_active and not escalated and (bool(hint) or net_decision is not None):
                        result.runtime_metadata["sandbox_denied"] = {
                            "denied": True, "sandbox_active": sandbox_active, "escalated": escalated,
                            "allow_unsandboxed": policy.allow_unsandboxed_commands,
                            "network_policy_decision": net_decision,
                            "output_excerpt": str(bg_cmd.output or "")[:2000], "exit_code": bg_cmd.exit_code,
                            "sandbox_unavailable": False,
                        }
                return result
            snapshot_args: dict[str, Any] = {"output_mode": "head_tail", "max_chars": max_chars}
            if max_output_tokens is not None:
                snapshot_args["max_output_tokens"] = max_output_tokens
            result = MonitorTool()._command_snapshot(
                background_manager, bg_cmd.command_id, snapshot_args, conversation_id=conversation_id,
                wall_time_seconds=round(max(0.0, time.monotonic() - started_monotonic), 4) if started_monotonic is not None else None,
                consume_output=True,
            )
            result.result_kind = "command"
            if bg_cmd.lifecycle.error.get("kind") == "timeout":
                result.status = "timeout"
            elif bg_cmd.status == "cancelled":
                result.status = "cancelled"
            result.display_summary = (
                f"Command running: {bg_cmd.command_id}"
                if bg_cmd.status == "running" else f"Exit code: {bg_cmd.exit_code}"
            )
            result.runtime_metadata.update(
                command_id=bg_cmd.command_id,
                session_id=bg_cmd.unified_session_id or None,
                process_status=bg_cmd.status,
                exit_code=bg_cmd.exit_code,
            )
            if bg_cmd.status == "running":
                result.content += (
                    f"\nThe process is still running; do not restart it. Continue with monitor(action='status', "
                    f"command_id='{bg_cmd.command_id}', cursor=<next_cursor>, yield_time_ms=10000). "
                    "Use action='write_stdin' for input or action='cancel' to stop this process."
                )
            elif bg_cmd.exit_code is not None:
                result.content = f"Exit code: {bg_cmd.exit_code}\n" + result.content
                if bg_cmd.status == "failed" and not bg_cmd.cleanup_pending and bg_cmd.lifecycle.error.get("kind") != "timeout":
                    bg_sandbox_active = capability.filesystem_isolated or capability.network_isolated
                    bg_hint = command_sandbox_recovery_hint(
                        bg_cmd.output, bg_cmd.exit_code,
                        sandbox_active=bg_sandbox_active,
                        escalated=escalated, allow_unsandboxed=policy.allow_unsandboxed_commands,
                    )
                    result.content += bg_hint
                    from backend.agent.tool_orchestrator import extract_network_policy_decision

                    bg_net_decision = extract_network_policy_decision(getattr(bg_cmd, "network_audit", ()))
                    if bg_sandbox_active and not escalated and (bool(bg_hint) or bg_net_decision is not None):
                        result.runtime_metadata["sandbox_denied"] = {
                            "denied": True,
                            "sandbox_active": bg_sandbox_active,
                            "escalated": escalated,
                            "allow_unsandboxed": bool(policy.allow_unsandboxed_commands),
                            "network_policy_decision": bg_net_decision,
                            "output_excerpt": str(bg_cmd.output or "")[:2000],
                            "exit_code": bg_cmd.exit_code,
                            "sandbox_unavailable": False,
                        }
                    hint = (_windows_command_portability_hint(command, bg_cmd.output, bg_cmd.exit_code)
                            if Path(argv[0]).stem in {"pwsh", "powershell"} else "")
                    if hint:
                        result.content += "\n\n" + hint
            return result

        if bg_cmd.status != "running":
            from backend.tools.monitor_tool import MonitorTool

            snapshot_args = {"output_mode": "head_tail", "max_chars": max_chars}
            if max_output_tokens is not None:
                snapshot_args["max_output_tokens"] = max_output_tokens
            result = MonitorTool()._command_snapshot(
                background_manager, bg_cmd.command_id, snapshot_args, conversation_id=conversation_id,
                wall_time_seconds=round(max(0.0, time.monotonic() - started_monotonic), 4) if started_monotonic is not None else None,
                consume_output=True,
            )
            result.runtime_metadata.update(
                command_id=bg_cmd.command_id,
                session_id=bg_cmd.unified_session_id or None,
                process_status=bg_cmd.status,
                exit_code=bg_cmd.exit_code,
            )
            return result

        sandbox_label = (
            "executor permissions" if isinstance(policy, EnvironmentCommandPolicy) else "bypass execution"
            if capability.backend == "full-access"
            else "OS sandbox"
        )
        wall_seconds = round(max(0.0, time.monotonic() - started_monotonic), 4) if started_monotonic is not None else 0.0
        unified_payload: dict[str, Any] = {
            "chunk_id": uuid.uuid4().hex[:6],
            "wall_time_seconds": wall_seconds,
            "output": "",
        }
        if bg_cmd.unified_session_id:
            unified_payload["session_id"] = bg_cmd.unified_session_id
        return ToolResult(
            content=(
                f"Background command started (ID: {bg_cmd.command_id})\n"
                f"Command: {command[:100]}\n"
                f"Working directory: {bg_cmd.cwd}\n"
                f"Sandbox: {sandbox_label}; background execution uses the same policy as foreground commands.\n"
                f"Use monitor(action='status', command_id='{bg_cmd.command_id}') to inspect live output and status.\n"
                f"Use monitor(action='write_stdin', command_id='{bg_cmd.command_id}', chars='...') to send exact input.\n"
                f"Use monitor(action='cancel', command_id='{bg_cmd.command_id}') to stop this exact owned process tree.\n"
                "Do not stop it with process-name matching or a broad system process command."
            ),
            display_summary=f"Started in background: {self.display_label}",
            status="success",
            runtime_metadata={"command_id": bg_cmd.command_id, "session_id": bg_cmd.unified_session_id or None,
                              "process_status": bg_cmd.status, "next_cursor": 0, "stdout_preview": "", "stderr_preview": "",
                              "unified_exec_output": unified_payload,
                              "terminal_hook": {"command_id": bg_cmd.command_id, "ready": False}},
        )

    async def _execute_foreground(
        self,
        command: str,
        cwd: str | None,
        timeout: float | None,
        context: Any,
        *,
        escalated: bool = False,
        env_overrides: dict[str, str] | None = None,
        max_chars: int | None = None,
        max_output_tokens: int | None = None,
        shell: str | None = None,
        login: bool | None = None,
        tty: bool = False,
        original_tool_args: dict[str, Any] | None = None,
        started_monotonic: float | None = None,
    ) -> ToolResult:
        """Execute a foreground shell command via SandboxRunner.

        When ``escalated`` is set (and the call passed the escalation approval
        gate), the command runs with bypass execution + network, mirroring the
        "retry outside the sandbox" path. Otherwise it runs under the normal
        workspace-write, no-network policy.
        """
        native = context.exec_policy_decision if context is not None else None
        workspace = None if native is not None else (
            Path(context.workspace_root).expanduser().resolve()
            if context is not None and getattr(context, "workspace_root", None)
            else Path(cwd).expanduser().resolve() if cwd else Path.cwd().resolve()
        )
        if native is not None:
            base_policy = replace(native.command.policy, timeout=timeout)
        else:
            base_policy = _workspace_sandbox_policy(
                workspace,
                context,
                timeout=timeout,
                env_overrides=env_overrides,
            )
        if native is None:
            base_policy = sandbox_policy_with_grants(base_policy, context)
        policy = (
            base_policy.escalated_preserving_denied_reads()
            if escalated or (native is None and _is_bypass_mode(context))
            else base_policy
        )
        policy = _with_network_approval_context(policy, context)
        from backend.terminal.executor_runner import command_runner

        runner = command_runner(policy)

        cancel_event = getattr(context, "cancel_event", None) if context else None
        stream_cb = getattr(context, "stream_callback", None) if context else None

        try:
            if native is not None:
                snapshot_workspace = (
                    Path(context.workspace_root).expanduser().resolve()
                    if context is not None and getattr(context, "workspace_root", None)
                    else (
                        Path(cwd).expanduser().resolve()
                        if cwd and not str(cwd).startswith("file:")
                        else None
                    )
                )
                argv = await _apply_shell_snapshot_to_argv(list(native.command.argv), context, snapshot_workspace)
            else:
                snapshot_path = await _resolve_shell_snapshot_for_command(context, workspace, shell=shell)
                argv = command_shell_argv(
                    command, shell=shell, login=login,
                    allow_login_shell=command_login_allowed(workspace),
                    native_windows_sandbox=runner.capability(cwd=cwd).backend == "windows-elevated-wfp",
                    shell_snapshot_path=snapshot_path,
                )
        except ValueError as exc:
            return self._error_result(str(exc))
        try:
            result = await runner.run(
                command,
                cwd=cwd,
                cancel_event=cancel_event,
                stream_callback=stream_cb,
                argv=argv,
                tty=tty,
                preserve_full_output=True,
                elicitations=context.run_context.elicitations if context is not None and context.run_context is not None else None,
            )
        except Exception as exc:
            if getattr(exc, "cleanup_pending", False):
                exc.cleanup_receipt = await self._retain_cleanup(
                    runner, command, cwd, context, str(exc.cleanup_reason),
                )
            raise
        cleanup_receipt = (
            await self._retain_cleanup(runner, command, cwd, context, result.cleanup_reason)
            if result.cleanup_pending else {}
        )
        if context is not None and context.run_context is not None and context.run_context.elicitations is not None:
            await context.run_context.elicitations.wait_until_clear(cancel_event)

        powershell = Path(argv[0]).stem in {"pwsh", "powershell"}
        wall_seconds = round(max(0.0, time.monotonic() - started_monotonic), 4) if started_monotonic is not None else 0.0
        tool_result = await to_thread_cancel_safe(
            self._foreground_result, result, command, timeout, context, policy,
            escalated, cleanup_receipt, max_chars, powershell, max_output_tokens, wall_seconds,
        )
        return tool_result

    def _foreground_result(
        self,
        result: SandboxResult,
        command: str,
        timeout: float | None,
        context: Any,
        policy: SandboxPolicy,
        escalated: bool,
        cleanup_receipt: dict[str, Any],
        max_chars: int | None,
        powershell: bool = True,
        max_output_tokens: int | None = None,
        wall_time_seconds: float = 0.0,
    ) -> ToolResult:
        """Read, retain and project the completed command's captured output."""
        sandbox_active = not policy.disable_os_sandbox
        stdout = read_captured_output(result.stdout_path, result.stdout)
        stderr = read_captured_output(result.stderr_path, result.stderr)
        captured_paths = (result.stdout_path, result.stderr_path)

        if result.sandbox_unavailable and sandbox_active:
            # The managed sandbox is required by policy but cannot be enforced.
            # The model may retry with the existing explicit escalation fields,
            # which are guarded by a fresh user approval in check_permission().
            cleanup_captured_output(*captured_paths)
            retry_hint = (
                ' Retry with sandbox_permissions="require_escalated" and a concise justification; '
            "the user must explicitly approve bypass execution."
                if policy.allow_unsandboxed_commands
                else " Managed policy forbids unsandboxed fallback."
            )
            tool_result = self._error_result(
                "The workspace sandbox is unavailable on this host, so the command was not run."
                f"{retry_hint}"
            )
            tool_result.runtime_metadata["sandbox_denied"] = {
                "denied": True,
                "sandbox_active": True,
                "escalated": escalated,
                "allow_unsandboxed": bool(policy.allow_unsandboxed_commands),
                "network_policy_decision": None,
                "output_excerpt": "sandbox unavailable",
                "exit_code": None,
                "sandbox_unavailable": True,
            }
            tool_result.cleanup_receipt = cleanup_receipt
            return tool_result

        exit_code = result.exit_code

        # A shell command can change workspace files (sed -i, codegen, git
        # checkout, ...). Its affected paths are unknowable without parsing
        # shell syntax, so invalidate derived views of this command's workspace.
        from backend.tools.file_tools_common import invalidate_workspace_file_caches

        from backend.permissions.environment_command import EnvironmentCommandPolicy

        if not isinstance(policy, EnvironmentCommandPolicy):
            invalidate_workspace_file_caches(file_tree_changed=True, clear_file_state=True, mutation_policy=policy)

        output = stdout + stderr

        if result.cancelled:
            status = "Command execution was cancelled/interrupted"
            is_failed_exit = True
            result_status = "cancelled"
        elif result.timed_out:
            status = f"Command timed out after {timeout:g} seconds"
            is_failed_exit = True
            result_status = "timeout"
        elif result.execution_error:
            status = f"Command execution error: {result.execution_error}"
            is_failed_exit = True
            result_status = "failed"
        else:
            status = f"Exit code: {exit_code}"
            is_failed_exit = exit_code != 0
            result_status = "success"

        # Codex escalate-on-failure: if a sandboxed command failed in a way that
        # looks caused by the sandbox (network blocked, permission denied), tell
        # the model it may retry once with escalated permissions (user-approved).
        # Only when we actually ran sandboxed and the model hasn't already
        # escalated — never advertise escalation after it was granted.
        from backend.agent.tool_orchestrator import extract_network_policy_decision

        fg_net_decision = extract_network_policy_decision(result.network_audit)
        escalation_hint = (
            command_sandbox_recovery_hint(
                stderr, exit_code, sandbox_active=sandbox_active,
                escalated=escalated, allow_unsandboxed=policy.allow_unsandboxed_commands,
            ) if is_failed_exit and not result.cancelled and not result.timed_out and not result.execution_error else ""
        )
        sandbox_denied_meta: dict[str, Any] | None = None
        if (
            is_failed_exit
            and not result.cancelled
            and not result.timed_out
            and not result.execution_error
            and sandbox_active
            and not escalated
            and (bool(escalation_hint) or fg_net_decision is not None)
        ):
            sandbox_denied_meta = {
                "denied": True,
                "sandbox_active": sandbox_active,
                "escalated": escalated,
                "allow_unsandboxed": bool(policy.allow_unsandboxed_commands),
                "network_policy_decision": fg_net_decision,
                "output_excerpt": (stderr or output)[:2000],
                "exit_code": exit_code,
                "sandbox_unavailable": False,
            }
        if escalation_hint:
            status = f"{status}{escalation_hint}"

        portability_hint = _windows_command_portability_hint(
            command,
            stderr,
            exit_code,
        ) if powershell else ""
        if portability_hint:
            status = f"{status}\n\n{portability_hint}"

        if cleanup_receipt:
            if context_unified_exec_enabled(context):
                recovery_id = cleanup_receipt["resource_id"]
                status += f"\nResource cleanup is still pending. Recovery command ID: {recovery_id}."
                if not cleanup_receipt.get("manual_recovery_required"):
                    status += f" Use monitor(action='cancel', command_id='{recovery_id}') to retry cleanup."
            else:
                status += "\nProcess cleanup is still pending with the execution owner; this command cannot be resumed."

        if self.name == "exec_command":
            # Native ExecCommandToolOutput retains the collected stream before
            # model truncation. It does not inherit Pi/Claude artifact storage
            # or their independent line/byte preview limits.
            cleanup_captured_output(*captured_paths)
            raw_payload: dict[str, Any] = {
                "chunk_id": uuid.uuid4().hex[:6],
                "wall_time_seconds": round(float(wall_time_seconds), 4),
                "original_token_count": approx_token_count(output),
                "output": output,
            }
            if exit_code is not None:
                raw_payload["exit_code"] = exit_code
            return ToolResult(
                content=output,
                is_error=result.cancelled or result.timed_out or bool(result.execution_error),
                status=result_status,
                error_kind="execution_error" if result.execution_error else None,
                runtime_metadata={"stdout_preview": stdout, "stderr_preview": stderr, "exit_code": exit_code,
                    "hook_output": output, "execution_error": result.execution_error,
                    "network_policy_decisions": list(result.network_audit),
                    **({"sandbox_denied": sandbox_denied_meta} if sandbox_denied_meta is not None else {}),
                    "unified_exec_output": raw_payload, "unified_exec_raw_output": raw_payload,
                    "unified_exec_max_output_tokens": max_output_tokens,
                    "command_completed": not (result.cancelled or result.timed_out or result.execution_error),
                    "process_status": result_status if result.cancelled or result.timed_out else "failed" if is_failed_exit else "completed"},
                cleanup_receipt=cleanup_receipt,
            )

        original_tokens = approx_token_count(output)
        token_truncated = False
        token_preview = output
        if max_output_tokens is not None:
            token_preview, original_tokens, token_truncated = truncate_output_to_token_budget(output, max_output_tokens)

        truncation = truncate_text_tail(output)
        if not truncation.truncated and not token_truncated and (max_chars is None or len(output) <= max_chars):
            cleanup_captured_output(*captured_paths)
            unified_payload: dict[str, Any] = {
                "chunk_id": uuid.uuid4().hex[:6],
                "wall_time_seconds": round(float(wall_time_seconds), 4),
                "output": token_preview,
            }
            if exit_code is not None:
                unified_payload["exit_code"] = exit_code
            return ToolResult(
                content=f"{status}\n\n{token_preview}" if token_preview else status,
                is_error=result.cancelled or result.timed_out or bool(result.execution_error),
                status=result_status,
                error_kind="execution_error" if result.execution_error else None,
                runtime_metadata={"stdout_preview": stdout, "stderr_preview": stderr, "exit_code": exit_code, "hook_output": output,
                    "execution_error": result.execution_error, "network_policy_decisions": list(result.network_audit),
                    **({"sandbox_denied": sandbox_denied_meta} if sandbox_denied_meta is not None else {}),
                    "unified_exec_output": unified_payload,
                    "command_completed": not (result.cancelled or result.timed_out or result.execution_error),
                    "process_status": result_status if result.cancelled or result.timed_out else "failed" if is_failed_exit else "completed"},
                cleanup_receipt=cleanup_receipt,
            )

        artifact_id = ""
        full_output_reference = ""
        try:
            artifact_id = self._artifact_store.save(
                content=output,
                source=f"run_command({command})",
                type="command_output",
            )
        except (OSError, ValueError):
            tool_call_id = str(
                getattr(context, "tool_call_id", "") or ""
            ).strip() or "run_command"
            persisted = persist_tool_result(
                output,
                tool_call_id,
                "run_command",
                force=True,
                conversation_id=str(getattr(context, "conversation_id", "") or ""),
                workspace_root=getattr(context, "workspace_root", None),
            )
            if persisted is not None:
                full_output_reference = persisted.filepath

        if artifact_id or full_output_reference:
            cleanup_captured_output(*captured_paths)
        else:
            raw_references = [path for path in captured_paths if path]
            full_output_reference = ", ".join(raw_references)

        start_line = max(1, truncation.total_lines - truncation.output_lines + 1)
        if truncation.last_line_partial:
            truncation_notice = (
                f"Showing the last {truncation.output_bytes} bytes of line {truncation.total_lines} "
                f"({MAX_TOOL_RESULT_BYTES} byte limit)."
            )
        elif truncation.truncated_by == "lines":
            truncation_notice = (
                f"Showing lines {start_line}-{truncation.total_lines} of {truncation.total_lines} "
                f"({MAX_TOOL_RESULT_LINES} line limit)."
            )
        else:
            truncation_notice = (
                f"Showing lines {start_line}-{truncation.total_lines} of {truncation.total_lines} "
                f"({MAX_TOOL_RESULT_BYTES} byte limit)."
            )
        preview = truncation.content
        if token_truncated:
            preview = token_preview
            truncation_notice = (
                f"Output view limited to {max_output_tokens} tokens "
                f"(original ~{original_tokens} tokens); full output retained."
            )
        elif max_chars is not None:
            preview = preview_text_output(output, max_chars)
            truncation_notice = f"Output view limited to {max_chars} characters plus omission marker; full output retained."
        if full_output_reference:
            truncation_notice += f" Full output: {full_output_reference}"

        unified_payload_trunc: dict[str, Any] = {
            "chunk_id": uuid.uuid4().hex[:6],
            "wall_time_seconds": round(float(wall_time_seconds), 4),
            "original_token_count": original_tokens,
            "output": preview,
        }
        if exit_code is not None:
            unified_payload_trunc["exit_code"] = exit_code

        return ToolResult(
            content=f"{status}\n\n[{truncation_notice}]",
            runtime_metadata={"stdout_preview": preview, "stderr_preview": "", "exit_code": exit_code, "hook_output": preview,
                "execution_error": result.execution_error, "network_policy_decisions": list(result.network_audit),
                **({"sandbox_denied": sandbox_denied_meta} if sandbox_denied_meta is not None else {}),
                "unified_exec_output": unified_payload_trunc,
                "command_completed": not (result.cancelled or result.timed_out or result.execution_error),
                "process_status": result_status if result.cancelled or result.timed_out else "failed" if is_failed_exit else "completed"},
            artifact_id=artifact_id or None,
            artifact_preview=preview,
            is_error=result.cancelled or result.timed_out or bool(result.execution_error),
            status=result_status,
            error_kind="execution_error" if result.execution_error else None,
            cleanup_receipt=cleanup_receipt,
        )

    async def _retain_cleanup(self, runner, command, cwd, context, reason) -> dict[str, Any]:
        manager = self._resolve_background_manager(context)
        owner = context.command_scope_id if context is not None else ""
        process = runner.process
        from backend.terminal.executor_runner import ExecutorCommandProcess

        receipt = {
            "resource_kind": "command",
            "resource_id": (process.process_id if isinstance(process, ExecutorCommandProcess)
                else str(process.pid) if process is not None else runner._container_name),
            "reason": reason,
            "requested": True,
            "acknowledged": True,
            "completed": False,
            "pending": 1,
        }
        if manager is not None and owner:
            metadata = getattr(context, "metadata", None) or {}
            retained = await manager.retain_foreground_cleanup(
                runner=runner, command=command, cwd=cwd or "",
                conversation_id=owner, task_id=str(getattr(context, "task_id", "") or ""),
                parent_run_id=str(metadata.get("run_id") or ""), reason=reason,
            )
            receipt["resource_id"] = retained.command_id
        else:
            receipt["manual_recovery_required"] = True
        return receipt


class ExecCommandTool(RunCommandTool):
    """Codex-canonical `exec_command` tool backed by RunCommandTool's sandbox & unified-exec engine."""

    name = "exec_command"
    supports_parallel_tool_calls = True
    display_label = "Exec command"
    description = "Runs a command in a PTY or pipes, returning output or a session ID for ongoing interaction."
    workspace_path_fields = ("workdir",)

    def get_spec(self):
        from backend.tools.contracts import ToolSpec

        return ToolSpec(
            name=self.name,
            capability="shell.execute",
            toolset="default",
            exposure="core",
            required_args=("cmd",),
        )

    def model_description(self, *, windows: bool | None = None) -> str:
        base = "Runs a command in a PTY, returning output or a session ID for ongoing interaction."
        if windows:
            return base + "\n\n" + _model_shell_description(windows=True)
        return base

    def model_description_for_policy(self, policy) -> str:
        if not policy.unified_exec_enabled:
            return (
                "Runs a command to completion and returns its output. The process is terminated on timeout or cancellation and cannot be resumed."
                + ("\n\n" + _model_shell_description(windows=True) if policy.windows_shell_guidance else "")
            )
        return self.model_description(windows=policy.windows_shell_guidance)

    def model_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.model_description(),
            parameters={
                "type": "object",
                "properties": {
                    "cmd": {"type": "string", "description": "Shell command to execute."},
                    "workdir": {"type": "string", "description": "Working directory for the command. Defaults to the turn cwd."},
                    "tty": {"type": "boolean", "description": "True allocates a PTY for the command; false or omitted uses plain pipes."},
                    "yield_time_ms": {
                        "type": "number",
                        "description": "Wait before yielding output. Defaults to 10000 ms; effective range is 250-30000 ms.",
                    },
                    "max_output_tokens": {
                        "type": "number",
                        "description": f"Output token budget. Defaults to {DEFAULT_MAX_OUTPUT_TOKENS} tokens; larger requests may be capped by policy.",
                    },
                    "shell": {"type": "string", "description": "Shell binary to launch. Defaults to the user's default shell."},
                    "login": {"type": "boolean", "description": "True runs the shell with -l/-i semantics; false disables them. Defaults to true."},
                    "sandbox_permissions": {
                        "type": "string",
                        "enum": ["use_default", "with_additional_permissions", "require_escalated"],
                        "description": "Per-command sandbox override. Defaults to `use_default`; use `with_additional_permissions` with `additional_permissions`, or `require_escalated` for unsandboxed execution.",
                    },
                    "additional_permissions": {
                        "type": "object",
                        "description": "Sandboxed filesystem or network access for this command; only with `sandbox_permissions: \"with_additional_permissions\"`.",
                    },
                    "justification": {
                        "type": "string",
                        "description": "User-facing approval question for `require_escalated`; omit otherwise.",
                    },
                    "prefix_rule": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Reusable approval prefix for `cmd`, only with `sandbox_permissions: \"require_escalated\"`.",
                    },
                },
                "required": ["cmd"],
                "additionalProperties": False,
            },
            output_schema=UNIFIED_EXEC_OUTPUT_SCHEMA,
        )

    def get_schema(self) -> ToolSchema:
        return self.model_schema()

    def model_schema_for_policy(self, policy) -> ToolSchema:
        schema = BaseTool.model_schema_for_policy(self, policy)
        properties = {**schema.parameters["properties"]}
        if policy.environment_count is not None:
            properties["environment_id"] = {
                "type": "string",
                "description": "Environment id from <environment_context>. Omit to use the primary environment.",
            }
        if policy.environment_login_parameter is False:
            properties.pop("login", None)
        if not policy.unified_exec_tty_enabled:
            properties.pop("tty", None)
        if not policy.unified_exec_enabled:
            properties.pop("tty", None)
            properties.pop("yield_time_ms", None)
            properties["timeout_ms"] = {
                "type": "number",
                "description": "Maximum command runtime. Defaults to 10000 ms.",
            }
        return replace(
            schema,
            description=self.model_description_for_policy(policy),
            parameters={**schema.parameters, "properties": properties},
            output_schema=UNIFIED_EXEC_OUTPUT_SCHEMA,
        )

    def get_execution_schema(self) -> ToolSchema:
        schema = self.model_schema()
        return replace(
            schema,
            parameters={
                **schema.parameters,
                "properties": {
                    **schema.parameters["properties"],
                    "timeout_ms": {"type": "number"},
                    "environment_id": {"type": "string"},
                },
            },
        )

    def streamed_input_preview(
        self,
        args: dict[str, Any],
        context: Any | None = None,
        prior: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        preview: dict[str, Any] = {}
        if isinstance(args.get("cmd"), str):
            preview["command"] = args["cmd"]
            preview["cmd"] = args["cmd"]
        if isinstance(args.get("workdir"), str):
            preview["cwd"] = args["workdir"]
            preview["workdir"] = args["workdir"]
        return preview

    async def execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        result = await super().execute(args, context=context)
        if not result.is_error:
            unified = result.runtime_metadata.get("unified_exec_output")
            if not isinstance(unified, dict) and result.runtime_metadata.get("intercepted_apply_patch"):
                unified = {
                    "chunk_id": "",
                    "wall_time_seconds": 0.0,
                    "output": result.content,
                }
            if isinstance(unified, dict):
                unified = dict(unified)
                raw = result.runtime_metadata.get("unified_exec_raw_output")
                if isinstance(raw, dict):
                    unified, code_result, hook_output = _native_exec_output_projections(
                        raw, context, result.runtime_metadata.get("unified_exec_max_output_tokens"),
                        omitted_bytes=result.runtime_metadata.get("unified_exec_omitted_bytes", 0))
                    result.runtime_metadata["hook_output"] = hook_output
                elif (
                    not result.runtime_metadata.get("intercepted_apply_patch")
                    and isinstance(unified.get("output"), str)
                ):
                    try:
                        budget_tokens = parse_max_output_tokens(
                            args.get("max_output_tokens"),
                            default=DEFAULT_MAX_OUTPUT_TOKENS,
                        )
                    except ValueError:
                        budget_tokens = DEFAULT_MAX_OUTPUT_TOKENS
                    if budget_tokens is not None:
                        out_text, orig_tokens, truncated = truncate_output_to_token_budget(
                            unified["output"], budget_tokens
                        )
                        unified["output"] = out_text
                        if truncated:
                            prior = int(unified.get("original_token_count") or 0)
                            unified["original_token_count"] = max(prior, orig_tokens)
                result.runtime_metadata["unified_exec_output"] = unified
                result.runtime_metadata["code_mode_result"] = code_result if isinstance(raw, dict) else unified
                result.content = unified_exec_response_text(unified)
                result.native_tool_output = result.content
        return result
