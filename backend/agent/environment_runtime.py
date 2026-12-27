"""Receiving-thread environment assembly shared by every query entry point."""
from __future__ import annotations

import asyncio
from collections.abc import Mapping
from dataclasses import replace
import logging
from pathlib import Path
from typing import Any
from uuid import uuid4

from backend.agent.environment_selection import (
    EnvironmentConfig, EnvironmentManagerLease, ThreadEnvironmentConfigDraft,
    ThreadEnvironmentDefaults, ThreadEnvironments, TurnEnvironmentRequest,
    TurnEnvironmentSelection, default_thread_environment_requests,
)
from backend.permissions.environment_scope import capture_environment_permission_profile
from backend.runtime_env import ShellEnvironmentPolicy
from backend.sandbox.policy import (FileSystemAccessMode, FileSystemPath,
    FileSystemSandboxEntry, FileSystemSandboxKind, SandboxEnforcement)
from backend.workspace.executor_paths import ExecutorPath
from backend.async_cleanup import to_thread_cancel_safe

logger = logging.getLogger(__name__)


def thread_environment_defaults(permission, config_stack) -> ThreadEnvironmentDefaults:
    config = config_stack.effective_config()
    windows_mode = config.get("windows", {}).get("sandbox")
    windows_type, windows_level = {
        None: ("none", "disabled"),
        "elevated": ("windowsRestrictedToken", "elevated"),
        "unelevated": ("windowsRestrictedToken", "restricted-token"),
        "mxc": ("windowsMxc", "disabled"),
    }[windows_mode]
    permission_facts = replace(permission, captured_mcp_permission_profile=None,
        captured_mcp_approval_store=None, captured_exec_policy=None, environment_scope=None)
    sandbox_mode = config_stack.requirements.sandbox_mode_for_permission_mode(
        permission.mode, sandbox_mode=permission.sandbox_mode)
    draft = ThreadEnvironmentConfigDraft(permission_facts, config_stack, sandbox_mode=sandbox_mode,
        allow_login_shell=config_stack.requirements.value_for("allow_login_shell", config.get("allow_login_shell", True)),
        shell_environment_policy=ShellEnvironmentPolicy.from_mapping(config.get("shell_environment_policy")),
        windows_sandbox_type=windows_type, windows_sandbox_level=windows_level,
        use_legacy_landlock=bool(config.get("features", {}).get("use_legacy_landlock", False)),
        exec_policy=None, mcp_policy=None,
        network_policy=None)
    return ThreadEnvironmentDefaults(draft, windows_type)


def _with_runtime_workspace_roots(selection: TurnEnvironmentSelection,
        config: EnvironmentConfig) -> EnvironmentConfig:
    profile = config.permission_profile
    if (config.sandbox_mode != "workspace-write"
            or profile.enforcement is not SandboxEnforcement.MANAGED
            or profile.file_system.kind is not FileSystemSandboxKind.RESTRICTED):
        return config
    unavailable = {ExecutorPath.parse(root) for root in selection.unavailable_runtime_workspace_roots}
    entries = tuple(entry for entry in profile.file_system.entries
        if not (entry.path.kind == "path" and entry.access is FileSystemAccessMode.WRITE
            and ExecutorPath.parse(str(entry.path.value)) in unavailable))
    writable = {ExecutorPath.parse(str(entry.path.value)) for entry in entries
        if entry.path.kind == "path" and entry.access is FileSystemAccessMode.WRITE}
    entries = (*entries, *(FileSystemSandboxEntry(FileSystemPath("path", root), FileSystemAccessMode.WRITE)
        for root in selection.runtime_workspace_roots if ExecutorPath.parse(root) not in writable))
    return replace(config, permission_profile=replace(profile,
        file_system=replace(profile.file_system, entries=entries)))


async def resolve_environment_config(selection, config, environment, info) -> EnvironmentConfig:
    if isinstance(config, EnvironmentConfig):
        return _with_runtime_workspace_roots(selection, config)
    profile = await capture_environment_permission_profile(config.permission, config.config_stack,
        selection.cwd, config.workspace_roots, info.get("platformOs"), environment.filesystem,
        user_home_uri=info.get("userHomeDir"),
        temporary_directory_uris=(tuple(info["temporaryDirectories"])
            if info.get("temporaryDirectories") is not None else None),
        windows_sandbox_type=config.windows_sandbox_type, windows_sandbox_level=config.windows_sandbox_level,
        use_legacy_landlock=config.use_legacy_landlock)
    shell_policy = config.shell_environment_policy
    if selection.environment_id == "local":
        from backend.services.local_environment_settings import worktree_shell_policy

        shell_policy = worktree_shell_policy(shell_policy, Path(ExecutorPath.parse(selection.cwd, platform_os=info.get("platformOs")).native))
    resolved = EnvironmentConfig(profile, config.workspace_roots, sandbox_mode=config.sandbox_mode,
        allow_login_shell=config.allow_login_shell, shell_environment_policy=shell_policy,
        windows_sandbox_type=config.windows_sandbox_type, windows_sandbox_level=config.windows_sandbox_level,
        use_legacy_landlock=config.use_legacy_landlock, exec_policy=config.exec_policy,
        mcp_policy=config.mcp_policy, network_policy=config.network_policy,
        selected_capability_roots=config.selected_capability_roots)
    return _with_runtime_workspace_roots(selection, resolved)


async def prepare_thread_environments(*, manager, defaults, cwd_uri: str,
        workspace_root_uris: tuple[str, ...], owner: ThreadEnvironments | None = None,
        requests: tuple[TurnEnvironmentRequest, ...] | None = None, inherited=None,
        manager_lease: EnvironmentManagerLease | None = None,
        selected_capability_roots: tuple[dict, ...] = (), project_source_cwd: str | None = None,
        configured_requests: tuple[TurnEnvironmentRequest, ...] | None = None,
        update_configured: bool = False) -> ThreadEnvironments:
    created_owner = owner is None
    if owner is None:
        owner = ThreadEnvironments(manager, defaults, resolve_config=resolve_environment_config,
            inherited=inherited, manager_lease=manager_lease.clone() if manager_lease is not None else None,
            selected_capability_roots=selected_capability_roots,
            inherited_cwd_uri=cwd_uri,
            inherited_workspace_root_uris=workspace_root_uris)
        if inherited is None and requests is None:
            requests = default_thread_environment_requests(manager, cwd_uri, workspace_root_uris)
    else:
        await owner.set_active_thread_defaults(defaults)
    if requests is None and inherited is None and (project_source_cwd == cwd_uri or owner.project_source_cwd == cwd_uri):
        selections = owner.selections()
        refreshed = tuple(replace(selection, workspace_roots=workspace_root_uris)
            if selection.environment_id == "local" and selection.cwd == cwd_uri and selection.config.kind == "FromThread" else selection
            for selection in selections)
        if refreshed != selections: await owner.update_selections(refreshed)
    if inherited is None and (requests is None or all(request.config.kind == "FromThread" for request in requests)):
        owner.project_source_cwd = project_source_cwd
    if requests is not None:
        sync_configured = update_configured or (created_owner and configured_requests is None)
        await owner.update_selections(
            (TurnEnvironmentSelection.from_request(request) for request in requests),
            update_configured=sync_configured,
        )
    if configured_requests is not None:
        await owner.update_configured_selections(
            TurnEnvironmentSelection.from_request(request) for request in configured_requests
        )
    return owner


async def capture_conversation_environments(*, environment_manager, execution_registry,
        conversation_repository, conversation_id: str, permission_context, config_stack,
        cwd_uri: str, workspace_root_uris: tuple[str, ...],
        requests: tuple[TurnEnvironmentRequest, ...] | None = None,
        selected_capability_roots: tuple[dict, ...] = (), require_existing_attachment: bool = False, project_source_cwd: str | None = None):
    """Capture the same store/thread owner used by WS, REST and the editor.

    Inputs come from the receiving host. Persisted prompts and context snapshots
    cannot carry a registered executor, Ready state or live lease into this API.
    The caller must close the returned snapshot after its final borrower.
    """
    store_identity = await asyncio.to_thread(conversation_repository.store_instance_id)
    runtime = execution_registry.thread_runtime(store_identity, conversation_id)
    defaults = thread_environment_defaults(permission_context, config_stack)
    async with runtime.environment_lock:
        if require_existing_attachment:
            from backend.environments.errors import ExecutorProtocolError

            if runtime.thread_environments is None or not any(
                    selection.cwd == cwd_uri for selection in runtime.thread_environments.selections()):
                raise ExecutorProtocolError("The conversation's original execution environment is not attached to its recorded workspace.")
        runtime.thread_environments = await prepare_thread_environments(
            manager=environment_manager, defaults=defaults, cwd_uri=cwd_uri,
            workspace_root_uris=workspace_root_uris, owner=runtime.thread_environments,
            requests=requests, selected_capability_roots=selected_capability_roots, project_source_cwd=project_source_cwd)
        return await runtime.thread_environments.snapshot()


async def prepare_run_environments(run_context, *, agent_session, permission_context,
        config_stack, workspace_root, conversation_id: str):
    manager = run_context.environment_manager
    if manager is None:
        return None
    cwd_uri = run_context.execution_cwd_uri or Path(workspace_root if workspace_root is not None else Path.cwd()).as_uri()
    roots = (cwd_uri,) if run_context.execution_cwd_uri or workspace_root is not None else ()
    project_source_cwd = None
    if not run_context.execution_cwd_uri and workspace_root is not None:
        from backend.workspace.project_sources import local_project_source_selection
        project_id, folders = await to_thread_cancel_safe(local_project_source_selection, workspace_root)
        roots = tuple(root.as_uri() for root in folders)
        project_source_cwd = cwd_uri if project_id is not None else None
    defaults = thread_environment_defaults(permission_context, config_stack)
    runtime = run_context.environment_thread_runtime
    lock = runtime.environment_lock if runtime is not None else run_context.environment_lock
    async with lock:
        existing = runtime.thread_environments if runtime is not None else run_context.thread_environments
        if run_context.execution_cwd_uri:
            from backend.environments.errors import ExecutorProtocolError

            if existing is None or not existing.selections() or existing.selections()[0].cwd != cwd_uri:
                raise ExecutorProtocolError("The conversation's original execution environment is not attached to its recorded workspace.")
        owner = await prepare_thread_environments(manager=manager, defaults=defaults,
            cwd_uri=cwd_uri, workspace_root_uris=roots, owner=existing,
            requests=run_context.environment_requests, inherited=run_context.inherited_turn_environments,
            manager_lease=run_context.environment_manager_lease,
            selected_capability_roots=run_context.selected_capability_roots, project_source_cwd=project_source_cwd)
        run_context.environment_requests = None
        run_context.thread_environments = owner
        if runtime is not None:
            runtime.thread_environments = owner
            runtime.retain_turn(asyncio.current_task(), run_context.lifecycle_cleanup_tasks)
            runtime.mcp_app_runtime = run_context.mcp_app_runtime
        elif agent_session is not None:
            agent_session.thread_environments = owner
            agent_session.owns_thread_environments = not run_context.retain_thread_environments
        if run_context.inherited_turn_environments is not None:
            await run_context.inherited_turn_environments.aclose()
            run_context.inherited_turn_environments = None
        if run_context.session_source == "desktop":
            from backend.agent.visualization_roots import create_local_visualization_directory

            host_capture = await owner.snapshot()
            try:
                local = host_capture.local()
                roots, unavailable_roots = (
                    await create_local_visualization_directory(run_context, conversation_id, local)
                    if local is not None else ((), ()))
                await owner.set_runtime_workspace_roots(roots, unavailable_roots)
            finally:
                await host_capture.aclose()
        return await run_context.capture_turn_environments()


def start_workspace_metadata_enrichment(run_context, permission_context, snapshot) -> None:
    if (run_context.responses_workspaces is not None and run_context.git_enrichment_task is None
            and snapshot is run_context.initial_turn_environments
            and (local := snapshot.single_local_environment()) is not None):
        from backend.agent.turn_metadata import enrich_turn_workspaces
        from backend.async_cleanup import retain_cleanup_task

        run_context.git_enrichment_task = asyncio.create_task(
            enrich_turn_workspaces(run_context, permission_context, local), name="turn-git-enrichment")
        retain_cleanup_task(run_context.git_enrichment_task, run_context.lifecycle_cleanup_tasks)


def _resolve_shared_message_board_mcp(run_context: Any, manager: Any | None = None) -> Any | None:
    """Walk active/host/source/root managers to share one `McpBoards` instance."""
    seen: set[int] = set()
    queue: list[Any] = []
    if manager is not None:
        queue.append(manager)
    if run_context is not None:
        for attr in ("mcp_manager", "environment_host_mcp_manager"):
            candidate = getattr(run_context, attr, None)
            if candidate is not None:
                queue.append(candidate)
        root_ctx = getattr(run_context, "coordination_root_context", None)
        root_rc = getattr(root_ctx, "run_context", None) if root_ctx is not None else None
        if root_rc is not None and root_rc is not run_context:
            for attr in ("mcp_manager", "environment_host_mcp_manager"):
                candidate = getattr(root_rc, attr, None)
                if candidate is not None:
                    queue.append(candidate)
    while queue:
        current = queue.pop(0)
        if current is None or id(current) in seen:
            continue
        seen.add(id(current))
        registry = getattr(current, "message_board_mcp", None)
        if registry is not None:
            return registry
        source = getattr(current, "source_manager", None)
        if source is not None:
            queue.append(source)
    return None


async def refresh_run_environment_capabilities(run_context, *, permission_context, config_stack,
        feature_flags, registry, artifact_store, workspace_root, conversation_id: str,
        turn_id: str, agent_session=None, mcp_optional_startup_grace_ms: int = 1000,
        message_board_tree_id: str = "", message_board_caller_id: str = "",
        message_board_handler: Any | None = None, message_board_boards: Any | None = None):
    if run_context.environment_manager is None:
        return None
    if (
        message_board_boards is None
        and feature_flags is not None
        and feature_flags.enabled("agent_message_board_mcp", False)
    ):
        message_board_boards = _resolve_shared_message_board_mcp(
            run_context,
            run_context.environment_host_mcp_manager,
        )
    snapshot = await prepare_run_environments(run_context, agent_session=agent_session,
        permission_context=permission_context, config_stack=config_stack,
        workspace_root=workspace_root, conversation_id=conversation_id)
    start_workspace_metadata_enrichment(run_context, permission_context, snapshot)
    if run_context.session_source == "desktop":
        from backend.agent.visualization_roots import _assert_current_turn
        from backend.conversations.turn_environment_state import TurnEnvironmentState

        repository = run_context.conversation_repository
        with repository.conversation_lifecycle(conversation_id):
            _assert_current_turn(run_context, conversation_id)
            if repository.get_conversation_summary(conversation_id) is None:
                raise asyncio.CancelledError("The admitted visualization thread no longer exists")
            await to_thread_cancel_safe(TurnEnvironmentState(repository).save, conversation_id, turn_id, snapshot)
            _assert_current_turn(run_context, conversation_id)
    from backend.mcp.environment_runtime import prepare_environment_capabilities

    previous = run_context.environment_capabilities
    from backend.mcp.connections import MCPConnectionPool
    connection_owner = run_context.environment_thread_runtime or agent_session or run_context
    if connection_owner.mcp_connections is None:
        connection_owner.mcp_connections = MCPConnectionPool()
    run_context.mcp_connections = connection_owner.mcp_connections
    run_context.owns_mcp_connections = connection_owner is run_context
    host_skills = run_context.environment_host_skill_manager
    context = run_context.context_builder
    if run_context.plugin_capabilities_changed and host_skills is not None:
        host_skills = await to_thread_cancel_safe(host_skills.snapshot, workspace_root,
            config_stack=run_context.plugin_capability_config, force_reload=True)
    elif previous is not None and previous.thread_id == conversation_id and previous.turn_id == turn_id:
        host_skills = previous.skill_manager
    elif context is not None and turn_id and context._skill_snapshot_turn_id == turn_id:
        # A reused SDK/fork owner can retain an earlier turn's host source.
        # The current query already captured its own fresh host inventory.
        host_skills = context.skill_manager
    if host_skills is not None and context is not None:
        # Parent host inventory is a discovery source, not the receiving
        # thread's scope. Bind before registry construction so prompt selection
        # and skill consumers use the same role/config/workspace projection.
        context.bind_skill_manager(host_skills, workspace_root, refresh=True, config_stack=run_context.plugin_capability_config or config_stack,
            force_reload=(context._skill_snapshot_turn_id != turn_id or bool(run_context.plugin_capabilities_changed)), turn_id=turn_id)
        host_skills = context.skill_manager
    prepared = await prepare_environment_capabilities(turn_environments=snapshot,
        environment_manager=run_context.environment_manager,
        host_mcp_manager=run_context.environment_host_mcp_manager,
        host_skill_manager=host_skills,
        config_stack=(run_context.plugin_capability_config if run_context.plugin_capabilities_changed else None),
        feature_flags=feature_flags, thread_id=conversation_id, turn_id=turn_id,
        session_source=run_context.session_source, isolated=run_context.isolated,
        is_subagent=run_context.is_subagent, local_cwd=Path(workspace_root or Path.cwd()).as_uri(),
        selected_capability_roots=snapshot.selected_capability_roots, previous=previous,
        restriction_product="codex", connection_pool=connection_owner.mcp_connections,
        disabled_plugin_ids=tuple(getattr(run_context, "disabled_plugin_ids", ()) or ()),
        optional_startup_grace_ms=mcp_optional_startup_grace_ms,
        mcp_disabled=run_context.mcp_servers_disabled,
        client_interaction_handler=(run_context.response_capture.reject_interaction
            if run_context.response_capture is not None else None),
        message_board_tree_id=message_board_tree_id,
        message_board_caller_id=message_board_caller_id,
        message_board_handler=message_board_handler,
        message_board_boards=message_board_boards)
    try:
        prepared.validate_required_skills()
        prepared.bind_registry(registry, artifact_store)
    except BaseException:
        await prepared.aclose()
        raise
    run_context.environment_capabilities = prepared
    run_context.mcp_manager = prepared.mcp_manager
    run_context.skill_manager = prepared.skill_manager
    if previous is not None:
        run_context.environment_retirement_tasks.add(previous.retire(run_context))
    return prepared


async def prepare_environment_companions(run_context, registry, agent_session, *, config_stack, trace=None):
    """Bind companions only after capturing the selected environments' network policies."""
    from backend.mcp.artifact_template_picker import register_artifact_template_picker
    from backend.mcp.cua_repl import register_cua_companion
    from backend.mcp.node_repl import register_node_companion
    from backend.network.runtime import prepare_environment_network_step

    run_context.network_step = await prepare_environment_network_step(
        environment_manager=run_context.environment_manager, snapshot=run_context.turn_environments,
        config_stack=config_stack, exec_policy_sources=run_context.exec_policy_owner.sources)
    if trace is not None:
        trace.mark("prepare_environment_network_step")
    execution = run_context.model_execution
    await register_node_companion(run_context, registry, agent_session, execution=execution)
    await register_artifact_template_picker(run_context, registry, execution=execution)
    await register_cua_companion(run_context, agent_session, execution=execution)


def _build_message_board_mcp_handler(tool_context: Any, actor: Any, *, backend: str):
    from backend.agent.message_board import AgentMessageBoard
    from backend.tools.agent_message_board_tools import READ_TOOLS

    async def _handle(caller_id: str, tool_name: str, arguments: Any) -> Any:
        del caller_id
        args = dict(arguments) if isinstance(arguments, Mapping) else {}
        board = AgentMessageBoard(actor.runtime.message_boards.open(actor.tree, backend), actor)
        request_id = f"{getattr(tool_context, 'turn_id', '')}:mcp:{tool_name}:{uuid4().hex}"
        limit = min(int(args.get("limit") or 20), 50)
        chars = (
            min(int(args.get("limit_chars") or 20_000), 20_000)
            if tool_name == "read_post"
            else min(int(args.get("max_chars_per_post") or 1000), 20_000)
        )
        result, recipients, notice = await board.run(
            tool_name,
            args,
            request_id=request_id,
            limit=max(1, limit),
            chars=max(1, chars),
        )
        if tool_name not in READ_TOOLS and notice is not None:
            for path in recipients:
                try:
                    target_path, target_id = actor.resolve(path)
                    actor.runtime.message_boards.deliver_or_queue(actor, target_path, target_id, notice)
                except ValueError:
                    logger.warning("Failed to deliver MCP message-board notification to %s", path, exc_info=True)
        return result

    return _handle


async def stop_message_board_mcp_for_turn(manager: Any, caller_id: str) -> bool:
    """Unbind `caller_id` from `manager`'s `McpBoards` registry, even under cancellation."""
    clean_caller = str(caller_id or "").strip()
    if manager is None or not clean_caller:
        return False
    stop = getattr(manager, "stop_message_board_thread", None)
    if not callable(stop):
        return False
    from backend.atomic_io import await_task_despite_cancellation

    return bool(await await_task_despite_cancellation(asyncio.ensure_future(stop(clean_caller))))


async def bind_message_board_mcp_for_turn(tool_context: Any, *, boards: Any | None = None) -> str:
    """Bind the active turn to `McpBoards` when `agent_message_board_mcp` is ON (default OFF).

    Returns the bound `caller_id`, or `""` when disabled or unavailable.
    """
    run_context = getattr(tool_context, "run_context", None)
    if run_context is None or getattr(run_context, "mcp_servers_disabled", False):
        return ""
    manager = getattr(run_context, "mcp_manager", None)
    if manager is None or not callable(getattr(manager, "bind_message_board_thread", None)):
        return ""
    snapshot = getattr(tool_context, "model_execution", None) or getattr(run_context, "model_execution", None)
    config = getattr(snapshot, "config", None) if snapshot is not None else None
    flags = getattr(config, "feature_flags", None) if config is not None else None
    if flags is not None:
        if not flags.enabled("agent_message_board_mcp", default=False):
            return ""
    elif callable(getattr(manager, "message_board_mcp_enabled", None)):
        if not manager.message_board_mcp_enabled():
            return ""
    else:
        return ""
    if callable(getattr(manager, "message_board_mcp_enabled", None)) and not manager.message_board_mcp_enabled():
        return ""

    backend = "local"
    if snapshot is not None and config is not None:
        from backend.agents.source_roles import source_agent_options

        options = source_agent_options(config, model=snapshot.model, definition=snapshot.model_info)
        if not options.get("message_board_enabled"):
            return ""
        configured_backend = str(options.get("message_board_backend") or "local")
        if configured_backend == "remote":
            return ""
        backend = configured_backend

    from backend.agent.message_board import BoardActor, MessageBoardError

    try:
        actor = BoardActor(tool_context)
    except MessageBoardError:
        return ""

    prepared = getattr(run_context, "environment_capabilities", None)
    if (
        prepared is not None
        and getattr(prepared, "mcp_manager", None) is manager
        and getattr(prepared, "message_board_caller_id", "") == actor.actor_id
    ):
        return actor.actor_id

    if boards is None:
        boards = _resolve_shared_message_board_mcp(run_context, manager)
    server = await manager.bind_message_board_thread(
        tree_id=actor.tree,
        caller_id=actor.actor_id,
        handler=_build_message_board_mcp_handler(tool_context, actor, backend=backend),
        boards=boards,
    )
    if server is None:
        return ""

    try:
        refreshed = False
        if callable(getattr(manager, "consume_message_board_mcp_refresh", None)):
            refreshed = bool(manager.consume_message_board_mcp_refresh(actor.actor_id))
        if refreshed and getattr(manager, "_runtime_configs", None) is not None:
            caller_configs = getattr(manager, "message_board_contributor_configs", None)
            if callable(caller_configs):
                board_configs = list(caller_configs(actor.actor_id))
            else:
                load_contributors = getattr(manager, "_load_contributor_configs", None)
                if callable(load_contributors):
                    from backend.agent.message_board_mcp import MCP_CONTRIBUTOR_ID

                    board_configs = [
                        cfg
                        for cfg in load_contributors()
                        if getattr(cfg, "source", None) == MCP_CONTRIBUTOR_ID
                    ]
                else:
                    board_configs = []
            if board_configs:
                stack = getattr(config, "config_layer_stack", None) if config is not None else None
                if stack is not None and callable(getattr(manager, "_apply_mcp_policies", None)):
                    from backend.mcp.policy import load_mcp_policy

                    policy = load_mcp_policy(
                        managed_settings_dir=getattr(manager, "_managed_settings_dir", None),
                        config_stack=stack,
                    )
                    board_configs = manager._apply_mcp_policies(board_configs, policy=policy)
                merged = {cfg.name: cfg for cfg in manager._runtime_configs}
                for cfg in board_configs:
                    merged[cfg.name] = cfg
                manager._runtime_configs = tuple(merged.values())
        if prepared is not None and getattr(prepared, "mcp_manager", None) is manager:
            prepared.message_board_caller_id = actor.actor_id
        elif prepared is None:
            from backend.mcp.environment_runtime import PreparedEnvironmentCapabilities

            run_context.environment_capabilities = PreparedEnvironmentCapabilities(
                manager,
                getattr(run_context, "skill_manager", None),
                (),
                (),
                None,
                False,
                str(getattr(tool_context, "conversation_id", "") or ""),
                str(getattr(tool_context, "turn_id", "") or ""),
                message_board_caller_id=actor.actor_id,
            )
    except BaseException:
        await stop_message_board_mcp_for_turn(manager, actor.actor_id)
        raise
    return actor.actor_id
