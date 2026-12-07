"""Permission-aware derivation of turn-local tool schemas."""

from __future__ import annotations

import fnmatch
import json
from dataclasses import dataclass, fields, replace
from typing import Any

from backend.agent.prompting import build_tool_runtime_guidance
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.tools.registry import ToolRegistry
from backend.tools.catalog import canonicalize_tool_schemas
from backend.tools.toolsets import ToolsetPolicy
from backend.tools.toolsets import SOURCE_MESSAGE_BOARD_TOOLS, SOURCE_V1_COORDINATION_TOOLS, SOURCE_V2_COORDINATION_TOOLS
from backend.llm.provider_contracts import normalize_tool_mode


WORKSPACE_REQUIRED_TOOL_PATTERNS = (
    "read_file",
    "write_file",
    "edit_file",
    "list_files",
    "grep_files",
    "glob_files",
    "fuzzy_search",
    "go_to_definition",
    "find_references",
    "lsp_*",
    "git_*",
    "run_command",
    "exec_command",
    "terminal_*",
    "read_terminal",
    "read_thread_terminal",
    "*worktree*",
    "workspace_*",
    "preview_*",
    "apply_patch",
    "notebook_edit",
    "enter_plan_mode",
    "exit_plan_mode",
    "task",
    "spawn_agent",
)


def permission_context_cache_key(context: PermissionContext | None) -> tuple[Any, ...]:
    if context is None:
        return ()
    # Schema visibility depends on approval policy, filesystem scope and sandbox
    # settings as well as mode. Use the complete turn permission contract.
    return (json.dumps(
        {field.name: getattr(context, field.name) for field in fields(context)},
        ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str,
    ),)


def workspace_bound_tool_names(tool_registry: ToolRegistry) -> set[str]:
    """Return workspace capabilities from the complete registered surface."""

    names: set[str] = set()
    for name in tool_registry.list_tools():
        tool = tool_registry.get_tool(name)
        has_workspace_path = bool(
            tool is not None and getattr(tool, "workspace_path_fields", ())
        )
        if has_workspace_path or any(
            fnmatch.fnmatch(name, pattern)
            for pattern in WORKSPACE_REQUIRED_TOOL_PATTERNS
        ):
            names.add(name)
    return names


def requested_tool_mode(*, default_code_mode_only: bool, model_execution: Any | None, llm: Any) -> str:
    configured_mode = getattr(llm, "configured_tool_mode", None)
    adapter_mode = configured_mode() if callable(configured_mode) else ""
    model_info = getattr(model_execution, "model_info", None)
    if model_info is not None:
        declared = str(
            getattr(model_info, "tool_mode", "")
            or getattr(model_execution.config.llm, "tool_mode", "")
            or adapter_mode
            or ""
        )
    elif model_execution is not None:
        declared = str(
            getattr(model_execution.config.llm, "tool_mode", "")
            or adapter_mode
            or ""
        )
    else:
        declared = str(adapter_mode or "")
    return normalize_tool_mode(declared) or ("code_mode_only" if default_code_mode_only else "code_mode")


def effective_toolset_policy(
    *,
    base_policy: ToolsetPolicy | None,
    tool_registry: ToolRegistry,
    disabled_tools: set[str],
    requires_explicit_workspace: bool,
    workspace_root: Any | None,
    permission_mode: str,
    tool_mode: str = "code_mode",
    hosted_web_search: bool = False,
    hosted_cached_search: bool = False,
    supports_search_tool: bool = False,
    model_execution: Any | None = None,
    multi_agent_version: str = "",
    config_snapshot: Any | None = None,
    model_name: str = "",
    model_info: Any | None = None,
    model_runtime: Any | None = None,
    is_subagent: bool = False,
    realtime_service: Any | None = None,
) -> ToolsetPolicy:
    """Build the one policy used by schema, discovery, and execution."""

    denied = set(disabled_tools)
    coordination_options = None
    spawn_model_catalog = None
    config = model_execution.config if model_execution is not None else config_snapshot
    model_name = model_execution.model if model_execution is not None else model_name
    model_info = model_execution.model_info if model_execution is not None else model_info
    model_runtime = getattr(model_execution, "model_runtime", model_runtime) if model_execution is not None else model_runtime
    if config is not None:
        from backend.tools.catalog import tool_spec_from_instance
        from backend.tools.source_tool_gates import source_execution_tool_denials

        denied.update(source_execution_tool_denials(config, tool_registry, model=model_name, definition=model_info))

        registration_policy = (base_policy or ToolsetPolicy.default()).with_disabled_tools(disabled_tools)

        def register_selected(tool, *, replace=False):
            if registration_policy.is_available(tool_spec_from_instance(tool, name=tool.name)):
                tool_registry.register(tool, replace=replace)

        from backend.agents.source_roles import source_agent_options
        from backend.llm.model_request_policy import source_model_request_capabilities
        from backend.tools.collaboration_tools import (
            CloseAgentTool,
            InterruptAgentTool,
            ListAgentsTool,
            ResumeAgentTool,
            SendInputTool,
            SpawnAgentTool,
            SpawnAgentV1Tool,
            WaitAgentTool,
            WaitAgentV1Tool,
        )
        from backend.tools.swarm_tools import FollowupTaskTool, SourceSendMessageTool
        coordination = source_agent_options(config, model=model_name, definition=model_info, version=multi_agent_version)
        from backend.agents.model_catalog import capture_spawn_model_catalog

        from backend.tools.registry import get_task_tool_delegate

        task = get_task_tool_delegate(tool_registry)
        if task is not None:
            spawn_model_catalog = capture_spawn_model_catalog(model_execution, coordination)
        v2_names = {"spawn_agent", "list_agents", "wait_agent", "interrupt_agent"}
        v1_names = set(SOURCE_V1_COORDINATION_TOOLS)
        legacy_names = {"task", "task_status", "task_stop", "send_message", "followup_task", "message_list",
            "task_create", "task_list", "task_get", "task_update", "task_output", "team_create", "team_list", "team_delete"}
        if not coordination["enabled"]:
            denied.update(v2_names | v1_names | legacy_names)
            denied.update(SOURCE_MESSAGE_BOARD_TOOLS)
        elif coordination["version"] == "v2":
            coordination_options = coordination
            if not isinstance(tool_registry.get_tool("send_message"), SourceSendMessageTool):
                register_selected(SourceSendMessageTool(), replace=True)
            if tool_registry.get_tool("followup_task") is None:
                register_selected(FollowupTaskTool())
            if task is not None:
                for tool in (SpawnAgentTool(task), ListAgentsTool(), WaitAgentTool(config, options=coordination), InterruptAgentTool()):
                    existing = tool_registry.get_tool(tool.name)
                    if existing is None:
                        register_selected(tool)
                    elif isinstance(existing, WaitAgentTool):
                        existing.refresh_options(coordination, config=config)
            existing_wait = tool_registry.get_tool("wait_agent")
            if isinstance(existing_wait, WaitAgentTool):
                existing_wait.refresh_options(coordination, config=config)
            denied.update(v1_names)
            denied.update(legacy_names - {"send_message", "followup_task"})
            if is_subagent and source_model_request_capabilities(model_name,
                    model_info).get("multi_agent_version") != "v2":
                denied.update(SOURCE_V2_COORDINATION_TOOLS)
            if not coordination["wait_agent_enabled"]:
                denied.add("wait_agent")
            if coordination["disable_direct_message"]:
                denied.update({"send_message", "followup_task"})
            if coordination["message_board_enabled"]:
                from backend.tools.agent_message_board_tools import SUPPORTED_BOARD_BACKENDS, message_board_tools

                if coordination["message_board_backend"] in SUPPORTED_BOARD_BACKENDS:
                    for tool in message_board_tools():
                        if tool_registry.get_tool(tool.name) is None:
                            register_selected(tool)
                else:
                    denied.update(SOURCE_MESSAGE_BOARD_TOOLS)
            else:
                denied.update(SOURCE_MESSAGE_BOARD_TOOLS)
        else:
            if task is not None:
                for tool in (
                    SpawnAgentV1Tool(task),
                    SendInputTool(),
                    ResumeAgentTool(),
                    WaitAgentV1Tool(config, options=coordination),
                    CloseAgentTool(),
                ):
                    existing = tool_registry.get_tool(tool.name)
                    if existing is None:
                        register_selected(tool)
                    elif isinstance(existing, WaitAgentV1Tool):
                        existing.refresh_options(coordination, config=config)
            existing_v1_wait = tool_registry.get_tool("multi_agent_v1__wait_agent")
            if isinstance(existing_v1_wait, WaitAgentV1Tool):
                existing_v1_wait.refresh_options(coordination, config=config)
            denied.update(v2_names)
            denied.update(SOURCE_MESSAGE_BOARD_TOOLS)
        from backend.tools.agent_user_tools import (
            RequestUserInputAsyncTool,
            RequestUserInputTool,
            SendMessageToUserAsyncTool,
        )
        from backend.tools.goal_tools import GoalTool
        from backend.tools.plan_tool import UpdatePlanTool
        from backend.tools.sleep_tool import CurrentTimeTool, SleepTool
        from backend.tools.source_tool_gates import source_utility_tool_gates
        factories = {
            "request_user_input": lambda: RequestUserInputTool(
                default_mode_enabled=config.feature_flags.enabled("default_mode_request_user_input")
            ),
            "request_user_input_async": RequestUserInputAsyncTool,
            "send_message_to_user_async": SendMessageToUserAsyncTool, "clock__curr_time": CurrentTimeTool,
            "clock__sleep": SleepTool, "update_plan": UpdatePlanTool,
            **{name: (lambda name=name: GoalTool(name, config)) for name in ("create_goal", "get_goal", "update_goal")}}
        for name, available in source_utility_tool_gates(config, model=model_name, definition=model_info, is_subagent=is_subagent).items():
            if not available:
                denied.add(name)
            elif tool_registry.get_tool(name) is None:
                register_selected(factories[name]())
    from backend.tools.web_tools import WebSearchTool

    from backend.tools.native_web_search import standalone_web_search_enabled
    if config is None or not standalone_web_search_enabled(config, model_info):
        denied.add("web__run")
    elif config is not None:
        from backend.llm.model_request_policy import resolve_web_search_mode
        if resolve_web_search_mode(config, permission_mode=permission_mode) == "disabled":
            denied.add("web__run")
    if config is not None:
        # Legacy direct-test executors never enter the native factory surface.
        denied.add("web_search")
    from backend.tools.native_image_generation import image_generation_available
    if not image_generation_available(config, model_info,
            model_runtime, getattr(model_execution, "provider", None)):
        denied.add("generate_image")

    search_tool = tool_registry.get_tool("web_search")
    if isinstance(search_tool, WebSearchTool):
        from backend.llm.model_request_policy import resolve_web_search_mode
        search_config = model_execution.config if model_execution is not None else config_snapshot
        search_mode = resolve_web_search_mode(search_config, permission_mode=permission_mode) if search_config is not None else "live"
        if search_mode == "disabled" or (search_mode == "cached" and not hosted_cached_search) or not search_tool.source_available(hosted_search=hosted_web_search):
            denied.add("web_search")
    if (
        requires_explicit_workspace
        and workspace_root is None
        and permission_mode != "bypass"
    ):
        denied.update(workspace_bound_tool_names(tool_registry))
    code_exec_tool = tool_registry.get_tool("exec") or tool_registry.get_tool("tool_exec")
    mode = tool_mode if code_exec_tool is not None else "direct"
    from backend.tools.source_tool_gates import source_mcp_resource_tool_denials

    denied.update(source_mcp_resource_tool_denials(tool_registry, mode))
    hosted_spec = None
    if config is not None:
        from types import SimpleNamespace
        from backend.tools.native_web_search import source_hosted_web_search_tool
        hosted_spec = source_hosted_web_search_tool(SimpleNamespace(config=config, model_info=model_info),
            permission_mode=permission_mode, standalone_available="web__run" not in denied
            and tool_registry.get_tool("web__run") is not None)
    policy = replace(
        (base_policy or ToolsetPolicy.default()).with_disabled_tools(denied),
        realtime_service=realtime_service if not is_subagent else None,
        unified_exec_enabled=config.feature_flags.enabled("unified_exec", True) if config is not None else True,
        unified_exec_tty_enabled=config.feature_flags.enabled("unified_exec_tty", True) if config is not None else True,
    )
    code_mode_config = (config.config_layer_stack.effective_config().get("code_mode", {})
        if config is not None and config.config_layer_stack is not None else {})
    from backend.feature_flags import load_code_mode_feature_config
    source_config_data = config.config_layer_stack.effective_config() if config is not None and config.config_layer_stack is not None else {}
    source_code_mode_config = load_code_mode_feature_config(source_config_data)
    source_code_mode_fields = (source_config_data.get("features") or {}).get("code_mode") or {}
    namespaces = {}
    for field in ("direct_only_tool_namespaces", "excluded_tool_namespaces"):
        values = code_mode_config.get(field, [])
        if not isinstance(values, list) or any(not isinstance(value, str) for value in values):
            raise ValueError(f"code_mode.{field} must be an array of strings")
        namespaces[field] = frozenset(values)
        source_values = getattr(source_code_mode_config, field)
        if isinstance(source_code_mode_fields, dict) and field in source_code_mode_fields:
            namespaces[field] = frozenset(source_values)
    policy = replace(
        policy,
        code_mode_only=mode == "code_mode_only",
        code_mode_enabled=mode != "direct" and policy.is_available(tool_registry.get_tool_spec(code_exec_tool.name)),
        supports_search_tool=supports_search_tool,
        native_web_literature_enabled=config is not None and "literature_search_query" in
            source_model_request_capabilities(model_name, model_info).get("experimental_supported_tools", []),
        imagegen_gif_enabled=config is not None and config.feature_flags.enabled("image_generation_animation"),
        default_exec_yield_time_ms=source_code_mode_config.default_exec_yield_time_ms
            if source_code_mode_config.default_exec_yield_time_ms is not None else 30_000,
        code_mode_input_schema_max_bytes=source_code_mode_config.tool_input_schema_max_bytes,
        image_detail_hidden=config is not None and config.feature_flags.enabled("unified_image_budget")
            and (bool(getattr(model_info, "supports_image_detail_original", False))
                or bool((getattr(model_info, "extra", {}) or {}).get("use_responses_lite"))),
        code_mode_tool_search_enabled=code_exec_tool is not None and (code_exec_tool.name != "exec"
            or config is not None and config.feature_flags.enabled("code_mode_tool_search")),
        model_messages=getattr(model_info, "model_messages", None),
        hosted_web_search_tool=hosted_spec,
        coordination_options=coordination_options,
        spawn_model_catalog=spawn_model_catalog,
        strict_third_party=mode == "code_mode_only" and config is not None and config.feature_flags.enabled("code_mode_only_strict_3p_tools"),
        direct_only_tool_namespaces=namespaces["direct_only_tool_namespaces"],
        excluded_tool_namespaces=namespaces["excluded_tool_namespaces"],
        supports_image_detail_original=bool(
            getattr(model_info, "supports_image_detail_original", False)
            if model_info is not None
            else getattr(getattr(config, "llm", None), "supports_image_detail_original", False)
        ),
    )
    if supports_search_tool and not any((spec := policy.project_tool_spec(tool_registry.get_tool_spec(tool.name))).exposure in {"deferred", "deferred_model_only"}
            and policy.is_available(spec) for tool in tool_registry.get_tools()):
        policy = policy.with_disabled_tools({"tool_search"})
    return policy


def tool_schema_names(schemas: list[dict[str, Any]]) -> set[str]:
    return {
        name
        for schema in schemas
        if (name := str((schema.get("function") or {}).get("name") or ""))
    }


@dataclass(frozen=True)
class TurnToolSchemaDerivation:
    permission_key: tuple[Any, ...]
    schema_key: tuple[str, ...]
    tool_schemas: list[dict[str, Any]]
    tool_names: list[str]
    runtime_guidance: str
    deferred_tools_prompt_block: str = ""
    derivation_key: tuple[Any, ...] = ()
    model_catalog: Any | None = None


def derive_turn_tool_schema_state(
    *,
    base_tool_schemas: list[dict[str, Any]],
    mcp_instructions: dict[str, str],
    tool_registry: ToolRegistry | None = None,
    permission_checker: PermissionChecker | None = None,
    permission_context: PermissionContext | None = None,
    toolset_policy: Any | None = None,
    mcp_registry_version: int = 0,
    previous: TurnToolSchemaDerivation | None = None,
    permission_decisions: dict[str, Any] | None = None,
) -> TurnToolSchemaDerivation:
    permission_key = permission_context_cache_key(permission_context)
    catalog = toolset_policy.spawn_model_catalog if toolset_policy is not None else None
    derivation_key = (
        tool_registry.schema_source if tool_registry is not None else None,
        tool_registry.version if tool_registry is not None else None,
        mcp_registry_version,
        toolset_policy.cache_key() if toolset_policy is not None else "",
        id(permission_checker),
        json.dumps(permission_checker.policy_snapshot(), sort_keys=True) if permission_checker is not None else "",
        tuple(sorted(mcp_instructions.items())),
        catalog,
    )
    if (previous is not None and previous.permission_key == permission_key
            and previous.derivation_key == derivation_key
            and previous.tool_schemas == base_tool_schemas):
        return previous
    canonical_base_schemas = canonicalize_tool_schemas(
        base_tool_schemas,
        tool_registry=tool_registry,
    )
    schema_key = tuple(
        json.dumps(schema, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        for schema in canonical_base_schemas
    )
    names = sorted(tool_schema_names(canonical_base_schemas))
    if catalog is not None and catalog.in_context and catalog.expose_overrides and tool_registry is not None:
        view = tool_registry.get_schema_view(catalog.tool_name, toolset_policy=toolset_policy,
            permission_checker=permission_checker, permission_context=permission_context,
            materialize_schema=False, permission_decisions=permission_decisions)
        if view is None or not (view.direct or view.code_mode_available
                or "tool_search" in names and view.exposure in {"deferred", "deferred_model_only"}):
            catalog = None
    else:
        catalog = None
    reachable_mcp_tools = set()
    reachable_mcp_servers = None
    if tool_registry is not None:
        views = (
            tool_registry.get_schema_view(
                name,
                toolset_policy=toolset_policy,
                permission_checker=permission_checker,
                permission_context=permission_context,
                materialize_schema=False,
                permission_decisions=permission_decisions,
            )
            for name in tool_registry.list_tools() if name.startswith("mcp__")
        )
        reachable_mcp_tools = {
            view.name for view in views
            if (view.direct or view.code_mode_available
                or ("tool_search" in names and view.exposure in {"deferred", "deferred_model_only"}))
        }
        reachable_mcp_servers = {
            server for name in reachable_mcp_tools
            if (server := getattr(tool_registry.get_tool(name), "server_name", ""))
        } or None
    return TurnToolSchemaDerivation(
        permission_key=permission_key,
        schema_key=schema_key,
        tool_schemas=canonical_base_schemas,
        tool_names=names,
        runtime_guidance=build_tool_runtime_guidance(canonical_base_schemas, mcp_instructions,
            reachable_mcp_tools=reachable_mcp_tools, reachable_mcp_servers=reachable_mcp_servers),
        deferred_tools_prompt_block="",
        derivation_key=derivation_key,
        model_catalog=catalog,
    )
