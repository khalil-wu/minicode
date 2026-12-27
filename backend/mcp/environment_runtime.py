"""Source per-server placement and catalog authority from captured selections."""
from __future__ import annotations

import asyncio
import os
from copy import deepcopy
from pathlib import PurePosixPath, PureWindowsPath
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Any

from backend.environments import ExecutorError
from backend.mcp.policy import mcp_policy_from_requirements
from backend.workspace.executor_paths import ExecutorPath

if TYPE_CHECKING:
    from backend.agent.environment_selection import TurnEnvironmentSnapshot
    from backend.mcp.manager import MCPServerConfig

_MCP_UNIX_CORE = ("HOME", "LOGNAME", "PATH", "SHELL", "USER", "__CF_USER_TEXT_ENCODING", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ")
_MCP_WINDOWS_CORE = ("PATH", "PATHEXT", "SHELL", "COMSPEC", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "USERNAME", "USERDOMAIN",
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PROGRAMDATA",
    "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "TMPDIR", "POWERSHELL", "PWSH")


@dataclass(frozen=True)
class MCPExecutionBinding:
    environment_id: str
    lease: object
    cwd_uri: str
    workspace_root_uris: tuple[str, ...]
    remote_env_policy: dict
    bearer_token_env_var: str | None


MCP_STARTUP_POLICY_EAGER = "Eager"
MCP_STARTUP_POLICY_DEFER_CACHED_STDIO = "DeferCachedStdio"
MCP_STARTUP_POLICY_DEFER_CACHED_SERVERS = "DeferCachedServers"


def _resolve_mcp_startup_policy(
    *,
    is_subagent: bool,
    feature_flags: Any,
    config_stack: Any,
) -> str:
    """Resolve `McpStartupPolicy` (`codex-rs/core/src/session/mcp_runtime.rs:381-391`).

    - Subagents always use ``DeferCachedServers``.
    - ``Feature::McpLazyStdioStartup`` selects ``DeferCachedStdio`` (defer only
      cached local stdio servers until first tool call).
    - Explicit ``MINICODE_MCP_LAZY_STARTUP`` / legacy ``mcp_lazy_startup`` still
      map cleanly for backward compatibility.
    """
    if is_subagent:
        return MCP_STARTUP_POLICY_DEFER_CACHED_SERVERS
    raw_env = os.environ.get("MINICODE_MCP_LAZY_STARTUP")
    if raw_env is not None:
        normalized = raw_env.strip().lower()
        if normalized in {"1", "true", "yes", "on"}:
            return MCP_STARTUP_POLICY_DEFER_CACHED_SERVERS
        if normalized in {"stdio", "defer_cached_stdio"}:
            return MCP_STARTUP_POLICY_DEFER_CACHED_STDIO
        if normalized in {"0", "false", "no", "off"}:
            return MCP_STARTUP_POLICY_EAGER
    if feature_flags is not None:
        if feature_flags.enabled("mcp_lazy_stdio_startup", False):
            return MCP_STARTUP_POLICY_DEFER_CACHED_STDIO
        if feature_flags.enabled("mcp_lazy_startup", False):
            return MCP_STARTUP_POLICY_DEFER_CACHED_SERVERS
    if config_stack is not None:
        try:
            effective = config_stack.effective_config()
            if isinstance(effective, dict) and effective.get("mcp_lazy_startup") is True:
                return MCP_STARTUP_POLICY_DEFER_CACHED_SERVERS
        except Exception:
            pass
    return MCP_STARTUP_POLICY_EAGER


def remote_mcp_environment_policy(names: tuple[str, ...], *, platform_os: str | None = None) -> dict:
    is_windows = (
        str(platform_os).strip().lower().startswith("win")
        if platform_os is not None and str(platform_os).strip()
        else os.name == "nt"
    )
    core = _MCP_WINDOWS_CORE if is_windows else _MCP_UNIX_CORE
    return {"inherit": "all" if names else "core", "ignoreDefaultExcludes": True,
        "exclude": [], "set": {}, "includeOnly": [*core, *names] if names else []}


@dataclass
class MCPAppEnvironmentLease:
    runtime: object
    borrow_released: bool = False

    async def aclose(self) -> None:
        runtime = self.runtime
        if runtime is not None:
            if not self.borrow_released:
                runtime._app_borrowers -= 1
                self.borrow_released = True
            if runtime._app_borrowers == 0 and runtime._app_close_requested:
                await runtime.aclose()
            self.runtime = None


class MCPEnvironmentRuntime:
    def __init__(self, environment_manager, turn_environments: TurnEnvironmentSnapshot | None, *, local_cwd: str,
            connection_pool=None):
        self.environment_manager = environment_manager
        self.snapshot = turn_environments.clone() if turn_environments is not None else None
        self.local_cwd = local_cwd
        self.borrowed = {}
        self.node_repl_companions = None
        self.cua_repl_companions = None
        self.cua_repl_config = None
        self._app_borrowers = 0
        self._app_close_requested = False
        self._close_lock = asyncio.Lock()
        self.connection_pool = connection_pool

    def for_connection(self):
        return MCPEnvironmentRuntime(self.environment_manager, self.snapshot, local_cwd=self.local_cwd)

    def acquire_app_lease(self) -> MCPAppEnvironmentLease:
        self._app_borrowers += 1
        return MCPAppEnvironmentLease(self)

    def permission_scope(self, environment_id: str):
        if self.snapshot is None:
            return None
        ready = next((entry for entry in self.snapshot.turn_environments()
            if entry.selection.environment_id == environment_id), None)
        return ready.permission_scope if ready is not None else None

    def apply_authority(self, config: MCPServerConfig) -> MCPServerConfig:
        if not config.enabled or self.snapshot is None:
            return config
        from backend.mcp.cua_repl import SOURCE_PREFIX as CUA_COMPANION_SOURCE

        declaration = self.cua_repl_config if config.source.startswith(CUA_COMPANION_SOURCE) else config
        selection = next((selection for selection in self.snapshot.all_selections()
            if selection.environment_id == config.environment_id), None)
        if selection is None:
            allowed = config.environment_id == "local" or config.selected_root_id is not None
        elif selection.config.kind == "FromThread":
            allowed = True
        elif selection.config.kind in {"Pending", "Failed"}:
            allowed = False
        else:
            policy = selection.config.value.mcp_policy
            if policy is None:
                allowed = True
            else:
                parsed = mcp_policy_from_requirements({"mcp_servers": policy.get("servers"), "plugins": policy.get("plugins")},
                    source=f"environment {config.environment_id}")
                if declaration.plugin_id is None:
                    requirement = parsed.requirements.get(declaration.name) if parsed.requirements is not None else None
                    allowed = parsed.requirements is None or requirement is not None and requirement.matches(declaration)
                else:
                    plugin_rules = parsed.plugin_requirements
                    has_plugin_servers = bool(plugin_rules)
                    rules = plugin_rules.get(declaration.plugin_id) if plugin_rules is not None else None
                    requirement = rules.get(declaration.plugin_server_name) if rules is not None else None
                    if has_plugin_servers:
                        allowed = requirement is not None and requirement.matches(declaration)
                    else:
                        allowed = parsed.requirements != {}
        return config if allowed else replace(config, enabled=False,
            disabled_reason=f"MCP server is unavailable under environment `{config.environment_id}` authority")

    async def bind_server(self, config: MCPServerConfig) -> MCPExecutionBinding | None:
        if config.credential_policy == "ExecutorOnly" and (config.environment_id == "local" or config.transport != "http"
            or config.env_http_headers or config.headers_helper):
            raise ValueError(f"executor-discovered MCP server '{config.name}' requires a remote HTTP transport without host environment headers or helpers")
        lease = None
        cwd, roots = self.local_cwd, ()
        if self.snapshot is not None:
            ready = next((entry for entry in self.snapshot.turn_environments()
                if entry.selection.environment_id == config.environment_id), None)
            if ready is not None:
                lease, cwd, roots = ready.lease, ready.selection.cwd, ready.config.workspace_roots
            else:
                starting = next((entry for entry in self.snapshot.starting()
                    if entry.selection.environment_id == config.environment_id), None)
                if starting is not None:
                    lease, cwd = starting.lease, starting.selection.cwd
                elif config.environment_id in self.snapshot.captured_environments():
                    if config.environment_id == "local" and config.transport == "http":
                        return None
                    raise ValueError(f"MCP server `{config.name}` references unavailable environment `{config.environment_id}`")
        if lease is None:
            environment = self.environment_manager.get_environment(config.environment_id)
            if environment is not None:
                if config.environment_id not in self.borrowed:
                    self.borrowed[config.environment_id] = environment.borrow()
                lease = self.borrowed[config.environment_id]
        if lease is None:
            if config.environment_id == "local" and config.transport == "http":
                return None
            if config.environment_id == "local":
                raise ValueError(f"local stdio MCP server `{config.name}` requires a local environment")
            raise ValueError(f"MCP server `{config.name}` references unknown environment id `{config.environment_id}`")
        if config.environment_id != "local" and config.transport not in {"stdio", "http"}:
            raise ValueError("executor MCP servers require stdio or Streamable HTTP transport")
        if config.environment_id != "local" and config.transport == "stdio" and not config.cwd:
            raise ValueError("executor stdio server requires an explicit cwd")
        platform: str | None = None
        info: dict[str, Any] | None = None
        if config.environment_id != "local" and config.transport == "stdio":
            info = await lease.environment.info()
            platform = info.get("platformOs") if isinstance(info, dict) else None
            native = PureWindowsPath(config.cwd) if platform == "windows" else PurePosixPath(config.cwd)
            if not config.cwd.startswith("file:") and not native.is_absolute():
                raise ValueError("executor stdio server requires an absolute cwd")
            cwd = ExecutorPath.resolve(config.cwd, cwd_uri=cwd, platform_os=platform).uri
        bearer = None
        if config.environment_id != "local" and config.bearer_token_env_var is not None:
            if info is None:
                info = await lease.environment.info()
                platform = info.get("platformOs") if isinstance(info, dict) else None
            capabilities = info.get("capabilities") if isinstance(info, dict) else None
            if isinstance(capabilities, dict) and capabilities.get("httpHeaderEnvVars", False):
                bearer = config.bearer_token_env_var
            elif config.credential_policy == "ExecutorOnly":
                raise ValueError(f"MCP server '{config.name}' requires executor-side environment credential resolution; "
                    "update the executor to a version that supports it (host fallback is disabled)")
        remote_names = tuple(name for name, source in config.env_vars if source == "remote")
        return MCPExecutionBinding(config.environment_id, lease, cwd, tuple(roots),
            remote_mcp_environment_policy(remote_names, platform_os=platform), bearer)

    async def aclose(self) -> None:
        self._app_close_requested = True
        if self._app_borrowers:
            return
        async with self._close_lock:
            errors: list[BaseException] = []
            try:
                for lease in list(self.borrowed.values()):
                    try:
                        await lease.aclose()
                    except Exception as exc:
                        errors.append(exc)
            finally:
                self.borrowed.clear()
                snapshot = self.snapshot
                self.snapshot = None
                if snapshot is not None:
                    try:
                        await snapshot.aclose()
                    except Exception as exc:
                        errors.append(exc)
            if len(errors) == 1:
                raise errors[0]
            if errors:
                raise BaseExceptionGroup("Failed to close MCP environment runtime leases", errors)


@dataclass
class PreparedEnvironmentCapabilities:
    mcp_manager: object
    skill_manager: object
    warnings: tuple[str, ...]
    discoveries: tuple
    runtime: MCPEnvironmentRuntime | None
    owns_mcp_manager: bool
    thread_id: str
    turn_id: str
    discovered_plugin_apps: dict[str, tuple[dict[str, str | None], ...]] = field(default_factory=dict)
    executor_hook_sources: tuple[Any, ...] = ()
    plugins_available: bool = False
    message_board_caller_id: str = ""

    def validate_required_skills(self) -> None:
        if self.runtime is not None and self.runtime.snapshot is not None:
            self.skill_manager.validate_required_skills(self.runtime.snapshot.required_skills())

    def bind_registry(self, registry, artifact_store) -> None:
        from backend.services.tool_registry_factory import register_mcp_tools
        from backend.tools.mcp_tools import ListMcpResourcesTool, ReadMcpResourceTool, ListMcpResourceTemplatesTool
        from backend.tools.skill_tools import bind_skill_tools

        previous = registry.mcp_tool_registry
        if previous is not None:
            for server_name in tuple(previous._server_tools):
                previous.unregister_server_tools(server_name)
        registry.mcp_tool_registry = None
        # spec_plan.rs::add_mcp_resource_tools owns only these three builtins.
        for tool in (ListMcpResourcesTool(self.mcp_manager), ReadMcpResourceTool(self.mcp_manager, artifact_store),
            ListMcpResourceTemplatesTool(self.mcp_manager)):
            if registry.get_tool(tool.name) is not None:
                registry.unregister(tool.name)
            tool.prepare_call = self.mcp_manager.prepare_server_call if self.mcp_manager is not None else None
            registry.register(tool)
        if self.mcp_manager is not None:
            register_mcp_tools(registry, self.mcp_manager, artifact_store, prepare_call=self.mcp_manager.prepare_server_call)
        bind_skill_tools(registry, self.skill_manager)

    def retire(self, run_context) -> asyncio.Task:
        context = run_context.context_builder
        tool_context = context._tool_execution_context if context is not None else None
        call_tasks = tool_context.cleanup_tasks_by_call if tool_context is not None else None
        code = run_context.code_execution
        cells = tuple(cell.task for cell in code.cells.values()
            if cell.task is not None and cell.registry.mcp_tool_registry is not None
            and cell.registry.mcp_tool_registry._mcp_manager is self.mcp_manager) if code is not None else ()
        pending_requests = (
            self.mcp_manager.pending_requests()
            if self.mcp_manager is not None and callable(getattr(self.mcp_manager, "pending_requests", None))
            else ()
        )
        consumers = tuple(task for task in (*cells, *run_context.lifecycle_cleanup_tasks,
            *pending_requests) if not task.done())

        async def close_after_consumers():
            # Cells retain their original registry even while waiting on a
            # timer. Timed-out tools retain their actual execution tasks in
            # the existing cleanup owner. Freeze those borrowers before this
            # retirement can itself be handed to that owner at turn end.
            if consumers:
                await asyncio.wait(consumers)
            # The registry can finish a cancelled wrapper after handing its
            # still-running child to this original call owner. Follow that
            # handoff without discovering retirement tasks in the shared
            # lifecycle set, or a later turn's replacement tool context.
            while call_tasks is not None and (pending := {task for task in call_tasks.values() if not task.done()}):
                await asyncio.wait(pending)
            # A retained cell can start its final RPC after retirement began;
            # the original client still owns any cancellation-resistant call.
            while pending := set(self.mcp_manager.pending_requests()):
                await asyncio.wait(pending)
            await self.aclose()

        return asyncio.create_task(close_after_consumers(), name="mcp-capabilities-retire")

    async def aclose(self) -> None:
        try:
            if self.owns_mcp_manager:
                await self.mcp_manager.stop_all()
            elif self.message_board_caller_id and self.mcp_manager is not None:
                stop_board = getattr(self.mcp_manager, "stop_message_board_thread", None)
                if callable(stop_board):
                    await stop_board(self.message_board_caller_id)
        finally:
            self.message_board_caller_id = ""
            if self.runtime is not None:
                await self.runtime.aclose()


async def _bind_prepared_message_board_mcp(
    manager: Any,
    prepared: PreparedEnvironmentCapabilities,
    *,
    feature_flags: Any,
    mcp_disabled: bool,
    tree_id: str,
    caller_id: str,
    handler: Any | None,
    boards: Any | None,
) -> list[Any]:
    """Bind per-thread `McpBoards` when `agent_message_board_mcp` is ON (default OFF)."""
    if (
        manager is None
        or mcp_disabled
        or not tree_id
        or not caller_id
        or handler is None
        or feature_flags is None
        or not feature_flags.enabled("agent_message_board_mcp", False)
        or not callable(getattr(manager, "bind_message_board_thread", None))
    ):
        return []
    server = await manager.bind_message_board_thread(
        tree_id=tree_id,
        caller_id=caller_id,
        handler=handler,
        boards=boards,
    )
    if server is None:
        return []
    clean_caller = str(caller_id).strip()
    prepared.message_board_caller_id = clean_caller
    if callable(getattr(manager, "consume_message_board_mcp_refresh", None)):
        manager.consume_message_board_mcp_refresh(clean_caller)
    caller_configs = getattr(manager, "message_board_contributor_configs", None)
    if callable(caller_configs):
        return list(caller_configs(clean_caller))
    load_contributors = getattr(manager, "_load_contributor_configs", None)
    if not callable(load_contributors):
        return []
    from backend.agent.message_board_mcp import MCP_CONTRIBUTOR_ID

    return [cfg for cfg in load_contributors() if getattr(cfg, "source", None) == MCP_CONTRIBUTOR_ID]


async def prepare_environment_capabilities(*, turn_environments, host_skill_manager, host_mcp_manager,
    feature_flags, thread_id: str, turn_id: str, session_source: str, isolated: bool,
    environment_manager, local_cwd: str, is_subagent: bool = False,
    previous: PreparedEnvironmentCapabilities | None = None, disabled_plugin_ids: tuple[str, ...] = (),
    disabled_skill_paths=None, restriction_product: str | None = "codex",
    selected_capability_roots: tuple[dict, ...] = (), connection_pool=None,
    optional_startup_grace_ms: int = 1000, mcp_disabled: bool = False,
    client_interaction_handler=None, config_stack=None,
    message_board_tree_id: str = "", message_board_caller_id: str = "",
    message_board_handler: Any | None = None,
    message_board_boards: Any | None = None) -> PreparedEnvironmentCapabilities:
    from backend.mcp.environment_discovery import discover_environment_http, selected_plugin_configs
    from backend.mcp.manager import MCPServerManager
    from backend.mcp.node_repl import SOURCE_PREFIX as NODE_COMPANION_SOURCE
    from backend.mcp.cua_repl import SOURCE_PREFIX as CUA_COMPANION_SOURCE, is_configured_cua
    from backend.mcp.cua_selection import select_cua_config
    from backend.skills.environment_catalog import (
        ExecutorCapabilityRoot,
        ExecutorSkillCatalog,
        discover_capabilities_v2,
        discover_executor_roots,
        discoveries_from_v2_response,
    )
    from backend.skills.manager import SkillManager

    del session_source  # The owner supplies explicit isolation/subagent/product facts.
    skills = host_skill_manager.clone_host_catalog() if host_skill_manager is not None else SkillManager()
    if turn_environments is None:
        prepared = PreparedEnvironmentCapabilities(host_mcp_manager, skills, (), (), None, False, thread_id, turn_id)
        try:
            if host_mcp_manager is not None:
                host_mcp_manager.capture_plugin_runtime(host_mcp_manager, skills,
                    disabled_plugin_ids=disabled_plugin_ids, mcp_disabled=mcp_disabled)
                prepared.plugins_available = host_mcp_manager.plugins_available()
                await _bind_prepared_message_board_mcp(
                    host_mcp_manager,
                    prepared,
                    feature_flags=feature_flags,
                    mcp_disabled=mcp_disabled,
                    tree_id=message_board_tree_id,
                    caller_id=message_board_caller_id,
                    handler=message_board_handler,
                    boards=message_board_boards,
                )
        except BaseException:
            await prepared.aclose()
            raise
        return prepared
    runtime = MCPEnvironmentRuntime(environment_manager, turn_environments, local_cwd=local_cwd,
        connection_pool=connection_pool)
    prepared = PreparedEnvironmentCapabilities(None, skills, (), (), runtime, False, thread_id, turn_id)
    try:
        ready = tuple(runtime.snapshot.turn_environments())
        restricted = any(not environment.permission_scope.has_full_disk_read_access() for environment in ready)
        high_level = restricted or feature_flags.enabled("executor_capability_discovery")
        roots = {}
        resolution_warnings = []
        attachments = [(environment.config_origin, selected)
            for environment in ready for selected in environment.config.selected_capability_roots]
        combined = [next((root for origin, root in attachments if origin == "Thread" and root["id"] == thread_root["id"]
            and root["location"]["environmentId"] == thread_root["location"]["environmentId"]), thread_root)
            for thread_root in selected_capability_roots]
        combined.extend(root for _origin, root in attachments)
        attachment_count = 0
        captured = runtime.snapshot.captured_environments()
        for index, selected in enumerate(combined):
            location = selected["location"]
            environment_id = location["environmentId"]
            if environment_id not in captured:
                resolution_warnings.append(f"ignoring capability root {selected['id']} without a captured turn environment")
                continue
            if selected["id"] in roots:
                kept = roots[selected["id"]]
                if (kept.environment_id, kept.path) != (environment_id, location["path"]):
                    resolution_warnings.append(f"ignoring selected capability root {selected['id']} with conflicting location")
                continue
            if index >= len(selected_capability_roots):
                if attachment_count == 256:
                    resolution_warnings.append("ignoring excess selected capability roots from ready environments")
                    break
                attachment_count += 1
            environment = next((entry for entry in ready if entry.selection.environment_id == environment_id), None)
            if environment is None:
                resolution_warnings.append(f"selected capability root {selected['id']} has no ready turn environment")
                continue
            roots[selected["id"]] = ExecutorCapabilityRoot(selected["id"], environment_id, location["path"],
                environment.environment, environment.permission_scope.sandbox_context() if restricted else None,
                environment.peer_info.get("platformOs"), high_level, restricted)
        cache = {entry.root.id: entry for entry in previous.discoveries} if previous is not None and previous.thread_id == thread_id else {}
        selected = tuple(roots.values())
        missing = tuple(root for root in selected if root.id not in cache or cache[root.id].root != root
            or cache[root.id].retryable or not high_level)
        discovered = await discover_executor_roots(missing)
        cache.update((entry.root.id, entry) for entry in discovered)
        v2_discoveries = []
        for environment in ready:
            if not environment.is_remote:
                continue
            peer_caps = (environment.peer_info.get("capabilities") or {}) if isinstance(environment.peer_info, dict) else {}
            if not peer_caps.get("capabilityDiscoveryV2", False):
                continue
            try:
                v2_response = await discover_capabilities_v2(
                    environment.environment,
                    cwd=environment.selection.cwd,
                    sandbox=environment.permission_scope.sandbox_context() if restricted else None,
                )
                for entry in discoveries_from_v2_response(
                    v2_response,
                    environment=environment.environment,
                    environment_id=environment.selection.environment_id,
                    cwd=environment.selection.cwd,
                    sandbox=environment.permission_scope.sandbox_context() if restricted else None,
                    platform_os=environment.peer_info.get("platformOs"),
                ):
                    if entry.root.id not in roots:
                        v2_discoveries.append(entry)
            except (ExecutorError, OSError, TimeoutError) as error:
                resolution_warnings.append(
                    f"failed V2 capability discovery in {environment.selection.environment_id}: {error}"
                )
        discoveries = (*tuple(cache[root.id] for root in selected), *tuple(v2_discoveries))
        catalog = ExecutorSkillCatalog(discoveries, disabled_paths=disabled_skill_paths, restriction_product=restriction_product)
        skills.attach_executor_catalog(catalog)
        prepared.discoveries = discoveries
        source = host_mcp_manager
        from backend.config import load_config_layer_stack

        loader = skills._loader
        captured_skill_stack = getattr(loader, "_discovery_config_stack", None) if skills._discovered else None
        source_stack = (
            config_stack
            if config_stack is not None
            else captured_skill_stack
            if captured_skill_stack is not None
            else load_config_layer_stack(
                cwd=source.workspace_root if source is not None else None,
                requirements_path=source._requirements_path if source is not None else None,
                managed_settings_dir=source._managed_settings_dir if source is not None else None,
            )
        )
        if (not skills._discovered
            or getattr(loader, "_discovery_config_fingerprint", None) != source_stack.fingerprint):
            loader._config_stack = source_stack
            skills.discover()
        prepared.skill_manager = skills
        host_plugin_snapshot = getattr(loader, "_plugin_snapshot", None)
        startup_policy = _resolve_mcp_startup_policy(
            is_subagent=is_subagent,
            feature_flags=feature_flags,
            config_stack=source_stack,
        )
        manager = MCPServerManager(config_path=source._config_path if source is not None else None,
            workspace_root=source.workspace_root if source is not None else None,
            elicitation_handler=(client_interaction_handler if client_interaction_handler is not None
                else source._elicitation_handler if source is not None else None),
            on_status_change=source._on_status_change if source is not None and client_interaction_handler is None else None,
            managed_settings_dir=source._managed_settings_dir if source is not None else None,
            requirements_path=source._requirements_path if source is not None else None,
            environment_runtime=runtime, runtime_configs=(),
            startup_policy=startup_policy,
            optional_startup_grace_ms=optional_startup_grace_ms, feature_flags=feature_flags,
            source_manager=source)
        prepared.mcp_manager = manager
        prepared.owns_mcp_manager = True
        # Dynamic kernels are admitted only after this step captures its
        # model/network scope and receiving owner; they are not host config.
        configs = {config.name: deepcopy(config) for config in source.load_config(config_stack=source_stack,
            **({"plugin_snapshot": host_plugin_snapshot} if host_plugin_snapshot is not None else {}))
            if not config.source.startswith((NODE_COMPANION_SOURCE, CUA_COMPANION_SOURCE))} if source is not None else {}
        warnings = [*resolution_warnings, *catalog.warnings]
        plugin_apps: dict[str, list[dict[str, str | None]]] = {}
        plugins, disabled_roots = selected_plugin_configs(
            manager,
            discoveries,
            enabled=feature_flags.enabled("plugins", True),
            disabled_plugin_ids=disabled_plugin_ids,
            warnings=warnings,
            discovered_apps=plugin_apps,
        )
        prepared.discovered_plugin_apps = {
            pid: tuple(decls) for pid, decls in plugin_apps.items() if decls
        }
        if disabled_roots:
            catalog.entries = [entry for entry in catalog.entries if entry.authority_id not in disabled_roots]
        if getattr(skills, "cloud_skill_state", None) is not None or catalog.entries:
            from backend.skills.cloud_catalog import (
                SelectedPluginInfo,
                SelectedPluginSnapshot,
                SkillCatalogAliases,
            )

            selected_plugin_infos: list[SelectedPluginInfo] = []
            seen_plugin_keys: set[tuple[str, str | None]] = set()
            for discovery in discoveries:
                root = discovery.root
                if root.id in disabled_roots or root.id in disabled_plugin_ids:
                    continue
                if discovery.bundle.get("error") is not None or discovery.bundle.get("plugin") is None:
                    continue
                exec_root_id = f"{root.environment_id}:{root.id}"
                key = (root.id, exec_root_id)
                if key not in seen_plugin_keys:
                    seen_plugin_keys.add(key)
                    selected_plugin_infos.append(
                        SelectedPluginInfo(plugin_id=root.id, selected_root_id=exec_root_id)
                    )
            for entry in catalog.entries:
                pid = getattr(entry, "plugin_id", None)
                if pid and entry.environment_id and pid not in disabled_plugin_ids and entry.authority_id not in disabled_roots:
                    exec_root_id = f"{entry.environment_id}:{pid}"
                    key = (pid, exec_root_id)
                    if key not in seen_plugin_keys:
                        seen_plugin_keys.add(key)
                        selected_plugin_infos.append(
                            SelectedPluginInfo(plugin_id=pid, selected_root_id=exec_root_id)
                        )
                rpid = getattr(entry, "remote_plugin_id", None)
                if rpid and rpid not in disabled_plugin_ids:
                    key = (rpid, None)
                    if key not in seen_plugin_keys:
                        seen_plugin_keys.add(key)
                        selected_plugin_infos.append(
                            SelectedPluginInfo(plugin_id=rpid, selected_root_id=None)
                        )
            selected_snapshot = SelectedPluginSnapshot(
                plugins=tuple(selected_plugin_infos),
                disabled_plugin_ids=frozenset(disabled_plugin_ids),
            )
            prior_aliases = (
                previous.skill_manager.unified_skill_catalog.aliases
                if (
                    previous is not None
                    and previous.thread_id == thread_id
                    and getattr(previous, "skill_manager", None) is not None
                    and getattr(previous.skill_manager, "unified_skill_catalog", None) is not None
                )
                else SkillCatalogAliases()
            )
            await skills.prepare_step_skill_catalog(
                turn_id=turn_id,
                discovery_v2=bool(feature_flags.enabled("skill_discovery_v2", False)),
                selected_plugins=selected_snapshot,
                aliases=prior_aliases,
            )
        for config in reversed(plugins):
            current = configs.get(config.name)
            if current is None or current.source.startswith("plugin:"):
                configs[config.name] = config
        registered = set()
        if not isolated and not mcp_disabled:
            for environment in ready:
                for config in await discover_environment_http(manager, environment, warnings):
                    current = configs.get(config.name)
                    if config.name in registered or current is not None and (current.environment_id != config.environment_id or not current.source.startswith("plugin:")):
                        continue
                    registered.add(config.name)
                    configs[config.name] = config
        from backend.mcp.policy import load_mcp_policy

        # Use the same captured policy layers for host config, automatic CUA
        # selection and the receiving catalog. The next step captures anew.
        policy = load_mcp_policy(managed_settings_dir=manager._managed_settings_dir, config_stack=source_stack)
        configs = {config.name: config for config in manager._apply_mcp_policies(list(configs.values()), policy=policy)}
        if mcp_disabled:
            configs.clear()
        else:
            selected_cua = await select_cua_config(configs, runtime=runtime, policy=policy, warnings=warnings)
            if selected_cua is not None:
                configs[selected_cua.name] = selected_cua
        selected_plugin_ids = tuple(discovery.root.id for discovery in discoveries
            if discovery.root.id not in disabled_roots
            and discovery.bundle.get("error") is None and discovery.bundle.get("plugin") is not None)
        manager.capture_plugin_runtime(source if source is not None else manager, skills,
            config_stack=source_stack, selected_plugin_ids=selected_plugin_ids,
            selected_plugin_apps=prepared.discovered_plugin_apps,
            disabled_plugin_ids=disabled_plugin_ids, mcp_disabled=mcp_disabled)
        prepared.plugins_available = manager.plugins_available()
        board_configs = await _bind_prepared_message_board_mcp(
            manager,
            prepared,
            feature_flags=feature_flags,
            mcp_disabled=mcp_disabled,
            tree_id=message_board_tree_id,
            caller_id=message_board_caller_id,
            handler=message_board_handler,
            boards=message_board_boards,
        )
        if board_configs:
            for cfg in manager._apply_mcp_policies(board_configs, policy=policy):
                configs[cfg.name] = cfg
        manager._runtime_configs = tuple(configs.values())
        if connection_pool is not None:
            connection_pool.reconcile({config.name for config in configs.values() if config.enabled})
        cua_configs = [config for config in configs.values() if is_configured_cua(config)]
        if len(cua_configs) > 1:
            raise ValueError("A receiving thread must select exactly one CUA runtime")
        if cua_configs:
            runtime.cua_repl_config = cua_configs[0]
            manager._runtime_configs = tuple(config for config in configs.values() if config is not cua_configs[0])
        await manager.start_all()
        from backend.plugins.executor_hooks import executor_plugin_hook_sources

        all_tools_by_server = manager.get_all_tools()

        def _lookup_enabled_tool(server_name: str, tool_name: str) -> Any:
            srv_cfg = manager.get_server_config(server_name)
            if srv_cfg is None or not srv_cfg.enabled:
                return None
            for tool_def in all_tools_by_server.get(server_name, ()):
                if getattr(tool_def, "name", None) == tool_name:
                    return tool_def
            return None

        prepared.executor_hook_sources = tuple(
            executor_plugin_hook_sources(
                discoveries,
                plugins_enabled=feature_flags.enabled("plugins", True),
                disabled_plugin_ids=disabled_plugin_ids,
                lookup_enabled_tool=_lookup_enabled_tool,
            )
        )
        prepared.warnings = tuple(warnings)
        return prepared
    except BaseException:
        await prepared.aclose()
        raise
