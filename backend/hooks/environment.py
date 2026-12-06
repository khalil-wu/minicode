"""Run selected environment hooks through their captured executor attachments."""
from __future__ import annotations

from collections.abc import Iterable, Mapping
import copy
from dataclasses import replace
import json
from typing import Any

from backend.hooks.manager import HookManager
from backend.hooks.models import (
    HookDefinition,
    HookEvent,
    HookSource,
    HookTrustStatus,
    normalized_hook_hash,
)
from backend.hooks.runners import HookExecutionError, HookExecutionResult, _entry_timeout_seconds
from backend.permissions.environment_command import EnvironmentCommandPolicy, executor_shell_argv
from backend.sandbox.policy import PermissionProfile
from backend.terminal.executor_runner import ExecutorCommandRunner
from backend.workspace.executor_paths import ExecutorPath

_TOOL_SCOPED_HOOK_EVENTS = frozenset({
    HookEvent.PRE_TOOL_USE,
    HookEvent.POST_TOOL_USE,
    HookEvent.POST_TOOL_USE_FAILURE,
})


def _environment_is_windows(environment: Any) -> bool:
    scope = getattr(environment, "permission_scope", None)
    cwd_uri = getattr(scope, "cwd_uri", None) if scope is not None else None
    platform_os = getattr(scope, "platform_os", None) if scope is not None else None
    if isinstance(cwd_uri, str) and cwd_uri.strip():
        try:
            return ExecutorPath.parse(cwd_uri, platform_os=platform_os).convention == "windows"
        except Exception:
            pass
    if isinstance(platform_os, str) and platform_os.strip():
        return platform_os.strip().lower().startswith("win")
    shell = getattr(environment, "shell", None)
    if isinstance(shell, Mapping):
        if str(shell.get("name") or "").strip().lower() in {"powershell", "cmd"}:
            return True
    return False


def _deduplicate_environments(environments: Iterable[Any]) -> list[Any]:
    seen: set[tuple[str, int]] = set()
    unique: list[Any] = []
    for environment in environments or ():
        if environment is None:
            continue
        config = getattr(environment, "config", None)
        if not getattr(config, "environment_hooks", None):
            continue
        selection = getattr(environment, "selection", None)
        env_id = str(getattr(selection, "environment_id", "") or "")
        env_obj = getattr(environment, "environment", environment)
        key = (env_id, id(env_obj))
        if key in seen:
            continue
        seen.add(key)
        unique.append(environment)
    return unique


def _normalize_environment_hooks(
    raw_hooks: Mapping[str, Any],
    *,
    target_windows: bool,
) -> dict[str, list[dict[str, Any]]]:
    """Filter strictly to `command` hooks and resolve `command_windows` for target executor OS."""
    normalized_events: dict[str, list[dict[str, Any]]] = {}
    if not isinstance(raw_hooks, Mapping):
        return normalized_events
    for raw_event, groups in raw_hooks.items():
        if not isinstance(groups, list):
            continue
        cleaned_groups: list[dict[str, Any]] = []
        for group in groups:
            if not isinstance(group, Mapping):
                continue
            raw_handlers = group.get("hooks")
            if not isinstance(raw_handlers, list):
                continue
            cleaned_handlers: list[dict[str, Any]] = []
            for raw_handler in raw_handlers:
                if not isinstance(raw_handler, Mapping):
                    continue
                handler_type = str(raw_handler.get("type") or "command").strip().lower()
                if handler_type != "command":
                    continue
                handler = copy.deepcopy(dict(raw_handler))
                handler["type"] = "command"
                command = str(handler.get("command") or "").strip()
                if target_windows:
                    win_cmd = handler.get("commandWindows", handler.get("command_windows"))
                    if win_cmd is not None:
                        command = str(win_cmd).strip()
                handler.pop("commandWindows", None)
                handler.pop("command_windows", None)
                if not command:
                    continue
                handler["command"] = command
                cleaned_handlers.append(handler)
            if cleaned_handlers:
                cleaned_group = dict(group)
                cleaned_group["hooks"] = cleaned_handlers
                cleaned_groups.append(cleaned_group)
        if cleaned_groups:
            normalized_events[str(raw_event)] = cleaned_groups
    return normalized_events


def _hooks_disabled_by_policy(parent: HookManager | None, context: Any) -> bool:
    if parent is not None:
        snapshot = getattr(parent, "snapshot", None)
        if snapshot is not None and getattr(snapshot, "disabled_reason", ""):
            return True
    run = getattr(context, "run_context", None) if context is not None else None
    model_exec = getattr(run, "model_execution", None) if run is not None else None
    config = getattr(model_exec, "config", None) if model_exec is not None else None
    if config is not None:
        feature_flags = getattr(config, "feature_flags", None)
        flags_map = getattr(feature_flags, "flags", None)
        if isinstance(flags_map, Mapping) and flags_map.get("codex_hooks") is False:
            return True
        stack = getattr(config, "config_layer_stack", None)
        if stack is not None:
            requirements = getattr(stack, "requirements", None)
            if requirements is not None:
                if getattr(requirements, "disable_all_hooks", None) is True:
                    return True
                if getattr(requirements, "allow_managed_hooks_only", None) is True:
                    return True
            effective_fn = getattr(stack, "effective_config", None)
            effective = effective_fn() if callable(effective_fn) else {}
            if isinstance(effective, Mapping):
                if effective.get("disable_all_hooks") is True:
                    return True
                if effective.get("allow_managed_hooks_only") is True:
                    return True
    return False


def _assemble_environment_hooks(
    context: Any,
    environments: Iterable[Any],
    *,
    parent: HookManager | None = None,
    include_events: frozenset[HookEvent] | None = None,
    exclude_events: frozenset[HookEvent] = frozenset(),
    replace_env_events: frozenset[HookEvent] = frozenset(),
) -> HookManager | None:
    if parent is None:
        run = getattr(context, "run_context", None) if context is not None else None
        parent = getattr(run, "hook_manager", None) if run is not None else None
    if _hooks_disabled_by_policy(parent, context):
        return parent
    sources = _deduplicate_environments(environments)
    if not sources:
        return parent
    def _event_allowed(event: HookEvent) -> bool:
        if include_events is not None and event not in include_events:
            return False
        return event not in exclude_events

    admitted_by_env: list[tuple[Any, HookManager]] = []
    for environment in sources:
        filtered = _normalize_environment_hooks(
            environment.config.environment_hooks,
            target_windows=_environment_is_windows(environment),
        )
        if not filtered:
            continue
        admitted = HookManager.from_settings({"hooks": filtered})
        if any(
            _event_allowed(event) and entries
            for event, entries in admitted.hooks.items()
        ):
            admitted_by_env.append((environment, admitted))
    if not admitted_by_env:
        return parent
    manager = parent.fork_for_turn(workspace_root=parent.workspace_root) if parent is not None else HookManager()
    manager.hooks = {
        event: [
            entry
            for entry in entries
            if not (event in replace_env_events and getattr(entry, "execution_environment", None) is not None)
        ]
        for event, entries in manager.hooks.items()
    }
    for environment, admitted in admitted_by_env:
        env_id = environment.selection.environment_id
        for event, entries in admitted.hooks.items():
            if not _event_allowed(event):
                continue
            manager.hooks.setdefault(event, []).extend(
                replace(
                    entry,
                    entry_id=f"environment:{env_id}:{entry.entry_id}",
                    execution_environment=environment,
                )
                for entry in entries
                if entry.hook_type == "command"
            )
    manager.bind_runtime(
        llm=getattr(context, "llm", None),
        tool_registry=getattr(context, "tool_registry", None),
        tool_context=context,
        mcp_executor=parent._mcp_executor if parent is not None else None,
    )
    return manager


def with_executor_plugin_hooks(
    context: Any,
    executor_hook_sources: Iterable[Any],
    *,
    parent: HookManager | None = None,
) -> HookManager | None:
    """Attach admitted executor-discovered inline `mcp_tool` cleanup hooks with trusted routing."""
    if parent is None:
        run = getattr(context, "run_context", None) if context is not None else None
        parent = getattr(run, "hook_manager", None) if run is not None else None
    if _hooks_disabled_by_policy(parent, context):
        return parent
    sources = [src for src in (executor_hook_sources or ()) if src is not None]
    if not sources:
        return parent

    from backend.hooks.manager import _HookEntry
    import re

    admitted_entries: list[tuple[HookEvent, _HookEntry]] = []
    for source in sources:
        plugin_id = str(getattr(source, "plugin_id", "") or "").strip()
        env_id = str(
            getattr(source, "mcp_environment_id", None)
            or getattr(source, "environment_id", None)
            or "local"
        ).strip() or "local"
        raw_metadata = getattr(source, "mcp_metadata", None)
        mcp_metadata = copy.deepcopy(dict(raw_metadata)) if isinstance(raw_metadata, Mapping) else {}
        source_path = str(getattr(source, "source_relative_path", "") or getattr(source, "manifest_path", "") or "")
        plugin_root = str(getattr(source, "plugin_root", "") or "")
        hooks_map = getattr(source, "hooks", None)
        if not isinstance(hooks_map, Mapping):
            continue
        for raw_event, groups in hooks_map.items():
            try:
                hook_event = HookEvent(str(raw_event))
            except ValueError:
                continue
            if not isinstance(groups, list):
                continue
            for group_idx, group in enumerate(groups):
                if not isinstance(group, Mapping):
                    continue
                raw_matcher = group.get("matcher")
                matcher_pattern = re.compile(str(raw_matcher)) if raw_matcher else re.compile(".*")
                handlers = group.get("hooks")
                if not isinstance(handlers, list):
                    continue
                for handler_idx, handler in enumerate(handlers):
                    if not isinstance(handler, Mapping):
                        continue
                    if str(handler.get("type") or "").strip().lower() != "mcp_tool":
                        continue
                    server = str(handler.get("server") or "").strip()
                    tool = str(handler.get("tool") or "").strip()
                    if not server or not tool:
                        continue
                    raw_input = handler.get("input")
                    hook_input = copy.deepcopy(dict(raw_input)) if isinstance(raw_input, Mapping) else {}
                    raw_timeout = handler.get("timeout", handler.get("timeout_seconds"))
                    timeout_val = (
                        float(raw_timeout)
                        if isinstance(raw_timeout, (int, float)) and not isinstance(raw_timeout, bool) and raw_timeout > 0
                        else None
                    )
                    admitted_entries.append((
                        hook_event,
                        _HookEntry(
                            matcher=matcher_pattern,
                            hook_type="mcp_tool",
                            server=server,
                            tool=tool,
                            input=hook_input,
                            entry_id=f"executor-plugin:{env_id}:{plugin_id}:{hook_event.value}:{group_idx}:{handler_idx}",
                            raw_matcher=str(raw_matcher or ""),
                            async_timeout=timeout_val,
                            plugin_root=plugin_root,
                            plugin_id=plugin_id,
                            status_message=str(handler.get("statusMessage") or handler.get("status_message") or ""),
                            source_path=source_path,
                            source=HookSource.PLUGIN.value,
                            environment_id=env_id,
                            metadata=mcp_metadata,
                        ),
                    ))
    if not admitted_entries:
        return parent
    manager = parent.fork_for_turn(workspace_root=parent.workspace_root) if parent is not None else HookManager()
    existing_ids = {
        entry.entry_id
        for entries in manager.hooks.values()
        for entry in entries
    }
    for hook_event, entry in admitted_entries:
        if entry.entry_id not in existing_ids:
            manager.hooks.setdefault(hook_event, []).append(entry)
            existing_ids.add(entry.entry_id)
    manager.bind_runtime(
        llm=getattr(context, "llm", None),
        tool_registry=getattr(context, "tool_registry", None),
        tool_context=context,
        mcp_executor=parent._mcp_executor if parent is not None else None,
    )
    return manager


def with_environment_hooks(
    context: Any,
    environments: Iterable[Any],
    *,
    parent: HookManager | None = None,
    executor_hook_sources: Iterable[Any] | None = None,
) -> HookManager | None:
    """Attach turn-level lifecycle command hooks and admitted executor plugin cleanup hooks."""
    manager = _assemble_environment_hooks(
        context,
        environments,
        parent=parent,
        exclude_events=_TOOL_SCOPED_HOOK_EVENTS,
    )
    sources = executor_hook_sources
    if sources is None and context is not None:
        run = getattr(context, "run_context", None)
        caps = getattr(run, "environment_capabilities", None) if run is not None else None
        sources = getattr(caps, "executor_hook_sources", None)
    if sources:
        manager = with_executor_plugin_hooks(
            context,
            sources,
            parent=manager,
        )
    return manager


def with_tool_environment_hooks(
    context: Any,
    environments: Iterable[Any],
    *,
    parent: HookManager | None = None,
) -> HookManager | None:
    """Attach tool-scoped command hooks strictly for the selected tool environment(s)."""
    tool_events = _TOOL_SCOPED_HOOK_EVENTS | {HookEvent.PERMISSION_REQUEST}
    return _assemble_environment_hooks(
        context,
        environments,
        parent=parent,
        include_events=tool_events,
        replace_env_events=tool_events,
    )


def collect_environment_hook_definitions(
    environments: Iterable[Any],
    *,
    start_order: int = 0,
) -> list[tuple[HookDefinition, str | None]]:
    """Collect deduplicated, target-OS-resolved `command` HookDefinitions for `hooks/list`."""
    results: list[tuple[HookDefinition, str | None]] = []
    next_order = start_order
    for env_obj in _deduplicate_environments(environments):
        sel = getattr(env_obj, "selection", None)
        env_id = str(getattr(sel, "environment_id", "") or "") or None
        filtered = _normalize_environment_hooks(
            env_obj.config.environment_hooks,
            target_windows=_environment_is_windows(env_obj),
        )
        for raw_event, groups in filtered.items():
            for group_idx, group in enumerate(groups):
                matcher = group.get("matcher")
                for handler_idx, h in enumerate(group.get("hooks") or ()):
                    cmd = str(h.get("command") or "").strip()
                    if not cmd:
                        continue
                    h_hash = normalized_hook_hash(
                        event=str(raw_event),
                        matcher=str(matcher) if matcher is not None else None,
                        handler=h,
                    )
                    defn = HookDefinition(
                        key=f"environment:{env_id or 'default'}:{raw_event}:{group_idx}:{handler_idx}",
                        event=str(raw_event),
                        handler_type="command",
                        matcher=str(matcher) if matcher is not None else None,
                        source_path=f"<environment:{env_id or 'default'}>",
                        source=HookSource.MANAGED_REQUIREMENTS,
                        display_order=next_order,
                        command=cmd,
                        server="",
                        tool="",
                        run_async=bool(h.get("async", False)),
                        status_message=str(h.get("statusMessage") or h.get("status_message") or ""),
                        is_managed=True,
                        enabled=True,
                        current_hash=h_hash,
                        trust_status=HookTrustStatus.MANAGED,
                    )
                    results.append((defn, env_id))
                    next_order += 1
    return results


async def execute_environment_hook(entry, *, event, json_input, event_name, runtime):
    environment = entry.execution_environment
    shell = environment.shell
    if shell is None:
        raise HookExecutionError("hook environment did not report a shell")
    command = entry.command
    if shell["name"] == "cmd":
        raise HookExecutionError("environment command hooks require PowerShell on Windows")
    if shell["name"] == "powershell":
        script = ("$global:LASTEXITCODE = 0\n"
            f"[Console]::In.ReadLine() | {command}\n"
            "if ($?) { exit 0 }\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nexit 1")
    else:
        script = f"IFS= read -r codex_hook_input; printf '%s' \"$codex_hook_input\" | (\n{command}\n)"
    argv = executor_shell_argv(environment, script)
    # Source environment hooks keep the owner's filesystem access while the
    # existing executor runner still enforces managed network policy.
    scope = replace(environment.permission_scope, permission_profile=PermissionProfile.disabled())
    cwd = ExecutorPath.parse(scope.cwd_uri, platform_os=scope.platform_os)
    input_data = {**json.loads(json_input), "cwd": cwd.native}
    payload = (json.dumps(input_data, ensure_ascii=True) + "\n").encode("utf-8")
    context = runtime.tool_context
    network_step = context.run_context.network_step if context.run_context is not None else None
    network = network_step.policy_for(environment) if network_step is not None else None
    policy = EnvironmentCommandPolicy(scope, environment, environment.config.shell_environment_policy,
        {"MINICODE_HOOK_EVENT": event_name, "MINICODE_PROJECT_DIR": cwd.native, **entry.env},
        _entry_timeout_seconds(entry, event), True, network_policy=network)
    runner = ExecutorCommandRunner(policy)
    output = {"stdout": bytearray(), "stderr": bytearray()}

    async def collect(text, stream):
        target = output[stream]
        target.extend(text.encode("utf-8")[:max(0, 1024 * 1024 - len(target))])

    async def send_input(process):
        if await process.handle.write(payload) != "accepted":
            raise HookExecutionError("hook process did not accept its input")

    result = await runner.run(command, cwd=scope.cwd_uri, argv=argv, keep_stdin_open=True,
        cancel_event=context.cancel_event, stream_callback=collect, process_ready_callback=send_input)
    if result.timed_out:
        error = HookExecutionError("environment command hook timed out")
        if result.cleanup_pending:
            error.cleanup_pending = True
            error.cleanup_reason = result.cleanup_reason
        raise error
    if result.cancelled:
        raise HookExecutionError("environment command hook cancelled")
    if result.execution_error:
        raise HookExecutionError(result.execution_error)
    stdout, stderr = (output[name].decode("utf-8", errors="replace") for name in ("stdout", "stderr"))
    return HookExecutionResult(stdout, stderr, result.exit_code, semantic_stdout=stdout,
        context_metadata={"provenance": {"type": "harness", "hook": True}})
