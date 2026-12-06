"""Connected, policy-filtered MCP tools used by configured lifecycle hooks."""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Mapping
import json
import re
import time
from copy import deepcopy
from dataclasses import dataclass
from typing import Any

from backend.hooks.runners import HookExecutionError
from backend.mcp.node_repl import SOURCE_PREFIX as _NODE_REPL_SOURCE_PREFIX

_PLACEHOLDER = re.compile(r"\$\{([^{}]+)\}")


def _is_builtin_lifecycle_hook_tool(server: str, tool: str, config: Any) -> bool:
    """Allow built-in hidden lifecycle hook tools (not advertised in tools/list)."""
    source = str(getattr(config, "source", "") or "")
    if server == "node_repl" and tool == "turn_ended" and source.startswith(_NODE_REPL_SOURCE_PREFIX):
        return True
    from backend.mcp.cua_repl import SOURCE_PREFIX as _CUA_REPL_SOURCE_PREFIX

    return server == "cua_repl" and tool == "turn_ended" and source.startswith(_CUA_REPL_SOURCE_PREFIX)


@dataclass(frozen=True)
class HookMcpOutput:
    text: str
    source_tool_namespace: str | None


def expand_mcp_input(template: dict[str, Any], hook_input: dict[str, Any]) -> dict[str, Any]:
    def path_value(path: str) -> Any:
        current = hook_input
        for field in path.split("."):
            if not isinstance(current, dict) or field not in current:
                raise HookExecutionError(f"hook input placeholder `${{{path}}}` was not found")
            current = current[field]
        return deepcopy(current)

    def resolve(value: Any) -> Any:
        if isinstance(value, dict):
            return {key: resolve(item) for key, item in value.items()}
        if isinstance(value, list):
            return [resolve(item) for item in value]
        if not isinstance(value, str):
            return value
        whole = _PLACEHOLDER.fullmatch(value)
        if whole:
            return path_value(whole[1])

        def substitute(match: re.Match[str]) -> str:
            resolved = path_value(match[1])
            return (
                resolved if isinstance(resolved, str)
                else json.dumps(resolved, ensure_ascii=False, separators=(",", ":"))
            )

        return _PLACEHOLDER.sub(substitute, value)

    return resolve(template)


async def _await_with_cancel(awaitable: Awaitable[Any], cancel_event: asyncio.Event | None) -> Any:
    if not isinstance(cancel_event, asyncio.Event):
        return await awaitable
    if cancel_event.is_set():
        close = getattr(awaitable, "close", None)
        if callable(close):
            close()
        raise asyncio.CancelledError
    work_task = asyncio.create_task(awaitable)
    cancel_task = asyncio.create_task(cancel_event.wait())
    try:
        done, _ = await asyncio.wait(
            {work_task, cancel_task},
            return_when=asyncio.FIRST_COMPLETED,
        )
        if cancel_task in done and cancel_event.is_set():
            work_task.cancel()
            await asyncio.gather(work_task, return_exceptions=True)
            raise asyncio.CancelledError
        return await work_task
    finally:
        cancel_task.cancel()
        await asyncio.gather(cancel_task, return_exceptions=True)
        if not work_task.done():
            work_task.cancel()
            await asyncio.gather(work_task, return_exceptions=True)


class HookMcpExecutor:
    def __init__(self, manager: Any):
        self.manager = manager

    async def execute(
        self,
        *,
        server: str,
        tool: str,
        input: dict[str, Any],
        timeout: float,
        tool_context: Any,
        metadata: Mapping[str, Any] | None = None,
        environment_id: str | None = None,
    ) -> HookMcpOutput:
        config = self.manager.get_server_config(server)
        if config is None or not config.enabled:
            raise HookExecutionError(f"MCP hook server is not enabled: {server}")
        deadline = time.monotonic() + float(timeout)
        cancel_event = getattr(tool_context, "cancel_event", None)
        if isinstance(cancel_event, asyncio.Event) and cancel_event.is_set():
            raise asyncio.CancelledError
        # Share one budget across server startup wait and the tool RPC itself
        # (Codex hook_mcp_executor wraps the entire wait_for_server + call).
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise HookExecutionError(f"MCP hook timed out after {timeout:g}s")
        try:
            async with asyncio.timeout(remaining):
                await _await_with_cancel(self.manager.prepare_server_call(server), cancel_event)
        except TimeoutError as error:
            raise HookExecutionError(f"MCP hook timed out after {timeout:g}s") from error
        except ConnectionError as error:
            raise HookExecutionError(f"MCP hook server is not connected: {server}: {error}") from error
        client = self.manager.get_client(server)
        if client is None:
            raise HookExecutionError(f"MCP hook server is not connected: {server}")
        if (
            not any(item.name == tool for item in self.manager.get_all_tools().get(server, ()))
            and not _is_builtin_lifecycle_hook_tool(server, tool, config)
        ):
            raise HookExecutionError(f"MCP hook tool is not enabled: {server}/{tool}")
        registry = getattr(tool_context, "tool_registry", None)
        mcp_registry = getattr(registry, "mcp_tool_registry", None) if registry is not None else None
        namespace = mcp_registry.source_tool_namespace(server, tool, manager=self.manager) if mcp_registry is not None else None
        context = tool_context
        run = getattr(context, "run_context", None) if context is not None else None
        capabilities = getattr(run, "environment_capabilities", None) if run is not None else None
        environment_runtime = getattr(capabilities, "runtime", None) if capabilities is not None else None
        effective_env_id = str(environment_id or getattr(config, "environment_id", None) or "local").strip() or "local"
        scope = (
            environment_runtime.permission_scope(effective_env_id)
            if environment_runtime is not None
            else None
        )
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise HookExecutionError(f"MCP hook timed out after {timeout:g}s")
        ctx_metadata = getattr(context, "metadata", None) if context is not None else None
        ctx_metadata = ctx_metadata if isinstance(ctx_metadata, Mapping) else {}
        ctx_permission = getattr(context, "permission", None) if context is not None else None
        ctx_sandbox = getattr(context, "sandbox_policy", None) if context is not None else None
        ctx_workspace = getattr(context, "workspace_root", None) if context is not None else None
        ctx_conversation_id = str(getattr(context, "conversation_id", "") or "") if context is not None else ""
        permission_provider = getattr(run, "permission_context_provider", None) if run is not None else None
        owner = {
            "session_id": (getattr(run, "mcp_owner_session_id", None) if run is not None else None)
            or (getattr(context, "session_id", None) if context is not None else None),
            "conversation_id": ctx_conversation_id,
            "task_id": getattr(context, "task_id", None) if context is not None else None,
            "turn_id": getattr(context, "turn_id", None) if context is not None else None,
            "run_id": str(ctx_metadata.get("run_id") or ""),
            "conversation_run_generation": ctx_metadata.get("conversation_run_generation"),
            "rollout_budget": ctx_metadata.get("_rollout_budget"),
            "mcp_manager": self.manager,
            "hook_manager": getattr(run, "hook_manager", None) if run is not None else None,
            "cancel_event": cancel_event,
            "permission_context_provider": permission_provider or (lambda: ctx_permission),
            "mcp_permission_profile": (
                ctx_sandbox.resolve(cwd=ctx_workspace)
                if effective_env_id == "local" and scope is None and ctx_sandbox is not None
                else None
            ),
            "mcp_permission_scope": scope,
            "environment_id": effective_env_id,
            "deadline_monotonic": deadline,
            "mcp_tool_timeout_sec": remaining,
        }
        request_meta: dict[str, Any] = dict(metadata) if isinstance(metadata, Mapping) else {}
        request_meta["threadId"] = ctx_conversation_id
        try:
            async with asyncio.timeout(remaining):
                result = await _await_with_cancel(
                    client.call_tool(
                        tool,
                        input,
                        request_owner=owner,
                        request_meta=request_meta,
                    ),
                    cancel_event,
                )
        except TimeoutError as error:
            raise HookExecutionError(f"MCP hook timed out after {timeout:g}s") from error
        raw_content = getattr(result, "content", None) or ()
        text = "\n".join(
            item["text"]
            for item in raw_content
            if isinstance(item, Mapping)
            and item.get("type") == "text"
            and isinstance(item.get("text"), str)
        )
        if getattr(result, "is_error", False):
            raise HookExecutionError(f"MCP tool returned an error: {text}")
        return HookMcpOutput(text, namespace)
