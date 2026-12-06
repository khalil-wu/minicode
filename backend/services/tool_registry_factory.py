"""Tool registry construction and attachment store factory."""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any

from backend.artifact.store import ArtifactStore
from backend.attachments.store import AttachmentStore
from backend.commands.catalog import get_builtin_command_catalog
from backend.config import AppConfig, load_config
from backend.mcp import MCP_MANAGER_UNSET
from backend.permissions.checker import PermissionChecker
from backend.tools.agent_tools import RequestUserInputTool, TaskTool
from backend.tools.apply_patch import ApplyPatchTool
from backend.tools.command_tool import ExecCommandTool
from backend.tools.code_execution import ExecTool, WaitTool
from backend.tools.context_window_tools import GetContextRemainingTool, NewContextTool
from backend.tools.monitor_tool import WriteStdinTool
from backend.tools.request_permissions import RequestPermissionsTool
from backend.tools.registry import ToolRegistry
from backend.tools.sleep_tool import CurrentTimeTool, SleepTool
from backend.tools.swarm_tools import (
    FollowupTaskTool,
    SourceSendMessageTool,
)

logger = logging.getLogger(__name__)
_WORKSPACE_ROOT_UNSET = object()

def register_legacy_compat_tools(
    registry: ToolRegistry,
    artifact_store: ArtifactStore,
    *,
    resolved_workspace_root: Path | None,
    config_snapshot: AppConfig,
    task_tool: Any | None = None,
    effective_mcp_manager: Any = None,
    llm_provider: Any | None = None,
) -> None:
    """Opt-in helper for legacy/internal callers explicitly requesting non-Codex tools."""
    from backend.tools.agent_artifact_tools import PresentFileTool
    from backend.tools.agent_tools import BriefTool, ReadArtifactTool, TaskStatusTool, TaskStopTool
    from backend.tools.ast_tools import FindReferencesTool, GoToDefinitionTool
    from backend.tools.browser_control_tool import BrowserControlTool
    from backend.tools.command_tool import RunCommandTool
    from backend.tools.code_execution import ToolExecTool, ToolWaitTool
    from backend.tools.file_tools import EditFileTool, ListFilesTool, ReadFileTool, WriteFileTool
    from backend.tools.fuzzy_search_tool import FuzzySearchTool
    from backend.tools.git_tools import GitCommitTool, GitDiffTool, GitLogTool, GitStatusTool
    from backend.tools.hatch_pet_tool import HatchPetTool
    from backend.tools.lsp_tools import (
        LSPDocumentSymbolsTool,
        LSPFindReferencesTool,
        LSPGoToDefinitionTool,
        LSPHoverTool,
    )
    from backend.tools.mcp_tools import (
        GetMcpPromptTool,
        ListMcpPromptsTool,
        ListMcpResourceNotificationsTool,
        SubscribeMcpResourceTool,
        UnsubscribeMcpResourceTool,
    )
    from backend.tools.monitor_tool import MonitorTool
    from backend.tools.notebook_tool import NotebookEditTool
    from backend.tools.plan_tool import EnterPlanModeTool, ExitPlanModeTool
    from backend.tools.preview_tool import PreviewServerTool
    from backend.tools.realtime_tools import (
        CaptureScreenContextTool,
        EndRealtimeVoiceCallTool,
        TransferVoiceCallTool,
    )
    from backend.tools.schedule_cron_tool import (
        ScheduleCronDeleteTool,
        ScheduleCronListTool,
        ScheduleCronTool,
    )
    from backend.tools.search_tools import GlobFilesTool, GrepFilesTool
    from backend.tools.swarm_tools import (
        MessageListTool,
        SendMessageTool,
        TaskCreateTool,
        TaskGetTool,
        TaskListTool,
        TaskOutputTool,
        TaskUpdateTool,
        TeamCreateTool,
        TeamDeleteTool,
        TeamListTool,
    )
    from backend.tools.terminal_tools import ReadTerminalTool, ReadThreadTerminalTool
    from backend.tools.thread_resource_tools import ThreadResourceTool
    from backend.tools.web_tools import WebFetchTool, WebSearchTool
    from backend.tools.worktree_tools import (
        CreateWorktreeTool,
        GetWorktreeCreationStatusTool,
        ListWorktreesTool,
        ListWorktreeSnapshotsTool,
        RemoveWorktreeTool,
        RestoreWorktreeTool,
        SnapshotWorktreeTool,
    )

    candidates: list[Any] = [
        ReadFileTool(artifact_store),
        WriteFileTool(),
        EditFileTool(),
        ListFilesTool(),
        NotebookEditTool(),
        GrepFilesTool(),
        GlobFilesTool(),
        FuzzySearchTool(resolved_workspace_root),
        RunCommandTool(artifact_store),
        MonitorTool(),
        ToolExecTool(),
        ToolWaitTool(),
        ReadTerminalTool(),
        ReadThreadTerminalTool(),
        BriefTool(),
        ReadArtifactTool(artifact_store, attachment_store=get_attachment_store()),
        PresentFileTool(),
        EndRealtimeVoiceCallTool(),
        CaptureScreenContextTool(),
        TransferVoiceCallTool(),
        *(
            ThreadResourceTool(name)
            for name in (
                "list_artifacts",
                "attach_artifact",
                "remove_artifact",
                "list_attachments",
                "create_attachment",
                "remove_attachment",
            )
        ),
        WebFetchTool(artifact_store),
        WebSearchTool(llm_provider),
        HatchPetTool(),
        GoToDefinitionTool(),
        FindReferencesTool(),
        LSPGoToDefinitionTool(),
        LSPFindReferencesTool(),
        LSPHoverTool(),
        LSPDocumentSymbolsTool(),
        GitStatusTool(resolved_workspace_root),
        GitDiffTool(resolved_workspace_root),
        GitLogTool(resolved_workspace_root),
        GitCommitTool(resolved_workspace_root),
        ListWorktreesTool(),
        CreateWorktreeTool(),
        GetWorktreeCreationStatusTool(),
        RemoveWorktreeTool(),
        SnapshotWorktreeTool(),
        RestoreWorktreeTool(),
        ListWorktreeSnapshotsTool(),
        PreviewServerTool(
            workspace_root=(
                str(resolved_workspace_root)
                if resolved_workspace_root is not None
                else None
            )
        ),
        ExitPlanModeTool(workspace_root=resolved_workspace_root),
        EnterPlanModeTool(workspace_root=resolved_workspace_root),
        ScheduleCronTool(),
        ScheduleCronListTool(),
        ScheduleCronDeleteTool(),
        SubscribeMcpResourceTool(effective_mcp_manager),
        UnsubscribeMcpResourceTool(effective_mcp_manager),
        ListMcpResourceNotificationsTool(effective_mcp_manager),
        ListMcpPromptsTool(effective_mcp_manager),
        GetMcpPromptTool(effective_mcp_manager),
    ]
    from backend.agents.source_roles import source_agent_options

    if source_agent_options(config_snapshot)["enabled"]:
        candidates.extend((
            TaskStopTool(), TaskStatusTool(), MessageListTool(),
            TaskCreateTool(), TaskListTool(), TaskGetTool(), TaskUpdateTool(), TaskOutputTool(),
            TeamCreateTool(), TeamListTool(), TeamDeleteTool(),
        ))
        if registry.get_tool("send_message") is None:
            candidates.append(SendMessageTool())
        if registry.get_tool("followup_task") is None:
            candidates.append(FollowupTaskTool())
    if task_tool is not None:
        candidates.append(task_tool)
    if config_snapshot.feature_flags.enabled("browser_use"):
        candidates.append(BrowserControlTool())
    for tool in candidates:
        if tool.name not in registry.list_tools():
            registry.register(tool, owner="legacy_compat")



def _current_bootstrap() -> Any | None:
    from backend.api import _state

    return _state.bootstrap



def get_attachment_store() -> AttachmentStore:
    """Create an attachment store from the current configured base dir."""
    return AttachmentStore()



def build_tool_registry(
    artifact_store: ArtifactStore,
    *,
    workspace_root: str | Path | None | object = _WORKSPACE_ROOT_UNSET,
    config: AppConfig | None = None,
    llm_provider: Any | None = None,
    mcp_manager: Any = MCP_MANAGER_UNSET,
    skill_manager: Any | None = None,
    include_legacy_tools: bool = False,
) -> ToolRegistry:
    """Build source core tools with explicit legacy compatibility opt-in.

    The registry captures one workspace/config snapshot for canonical spawn
    delegates and optional legacy tools. Connected MCP tools remain dynamic.
    """
    if workspace_root is _WORKSPACE_ROOT_UNSET:
        from backend.workspace.state import get_active_workspace_root

        resolved_workspace_root = get_active_workspace_root()
    elif workspace_root is None:
        resolved_workspace_root = None
    else:
        resolved_workspace_root = Path(workspace_root).expanduser().resolve()
    config_snapshot = config or load_config(cwd=resolved_workspace_root)
    from backend.agent.token_budget_activation import prepare_token_budget_for_startup, resolve_context_window_config
    config_snapshot = prepare_token_budget_for_startup(config_snapshot)
    from backend.tools.source_tool_gates import source_utility_tool_gates
    utility_gates = source_utility_tool_gates(config_snapshot)
    registry = ToolRegistry()

    # --- Core shell & patch tools (codex-rs spec_plan.rs:add_shell_tools + apply_patch) ---
    if config_snapshot.feature_flags.enabled("shell_tool", True):
        registry.register(ExecCommandTool(artifact_store))
        if config_snapshot.feature_flags.enabled("unified_exec", True):
            registry.register(WriteStdinTool())

    registry.register(ApplyPatchTool())

    if config_snapshot.feature_flags.enabled("view_image", True):
        from backend.tools.view_image import ViewImageTool

        registry.register(ViewImageTool())
    if config_snapshot.feature_flags.enabled("multi_env_copy_file"):
        from backend.tools.multi_env_copy_file import MultiEnvCopyFileTool

        registry.register(MultiEnvCopyFileTool())
    if config_snapshot.feature_flags.enabled("deferred_executor"):
        from backend.tools.wait_for_environment import WaitForEnvironmentTool

        registry.register(WaitForEnvironmentTool())

    # --- Canonical Code Mode tools (`exec` / `wait`, code-mode-protocol/src/lib.rs:61-62) ---
    registry.register(ExecTool())
    registry.register(WaitTool())

    # --- Core utility tools (spec_plan.rs:add_core_utility_tools) ---
    from backend.tools.plan_tool import UpdatePlanTool
    if utility_gates["update_plan"]:
        registry.register(UpdatePlanTool())
    if utility_gates["clock__sleep"]:
        registry.register(SleepTool())
    if utility_gates["clock__curr_time"]:
        registry.register(CurrentTimeTool())
    if utility_gates["request_user_input"]:
        registry.register(
            RequestUserInputTool(
                default_mode_enabled=config_snapshot.feature_flags.enabled(
                    "default_mode_request_user_input"
                )
            )
        )
    if config_snapshot.feature_flags.enabled("request_permissions_tool"):
        registry.register(RequestPermissionsTool())
    if config_snapshot.feature_flags.enabled("token_budget"):
        from backend.agent.token_budget_activation import resolve_context_window_tool_message

        model_messages = getattr(getattr(config_snapshot, "llm", None), "model_messages", None)
        registry.register(
            NewContextTool(
                resolve_context_window_config(config_snapshot),
                tool_message=resolve_context_window_tool_message(model_messages, "new_context"),
            )
        )
        registry.register(
            GetContextRemainingTool(
                tool_message=resolve_context_window_tool_message(model_messages, "get_context_remaining"),
            )
        )
    from backend.tools.goal_tools import GoalTool
    for name in ("create_goal", "get_goal", "update_goal"):
        if utility_gates[name]:
            registry.register(GoalTool(name, config_snapshot))
    from backend.tools.agent_user_tools import RequestUserInputAsyncTool, SendMessageToUserAsyncTool
    if utility_gates["request_user_input_async"]:
        registry.register(RequestUserInputAsyncTool())
    if utility_gates["send_message_to_user_async"]:
        registry.register(SendMessageToUserAsyncTool())

    # --- Official collaboration tools (spec_plan.rs:add_collaboration_tools) ---
    # Keep TaskTool as the internal subagent runner delegate without exposing
    # a non-Codex `task` model tool in the default Codex profile.
    task_tool = TaskTool(
        config_snapshot=config_snapshot,
        llm_provider=llm_provider,
        tool_registry_provider=lambda: registry,
        artifact_store=artifact_store,
        permission_checker_provider=PermissionChecker(
            config_snapshot.permissions,
            resolved_workspace_root,
        ),
        agent_settings_provider=config_snapshot.agent,
        token_budget_provider=config_snapshot.token_budget,
        workspace_root=resolved_workspace_root,
    )
    from backend.agents.source_roles import source_agent_options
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
    registry._task_tool_delegate = task_tool
    coordination = source_agent_options(config_snapshot)
    if coordination["enabled"] and coordination["version"] == "v2":
        collaboration_tools = [
            SpawnAgentTool(task_tool),
            ListAgentsTool(),
            InterruptAgentTool(),
        ]
        if not coordination["disable_direct_message"]:
            collaboration_tools.extend((SourceSendMessageTool(), FollowupTaskTool()))
        if coordination["wait_agent_enabled"]:
            collaboration_tools.append(WaitAgentTool(config_snapshot))
        for tool in collaboration_tools:
            registry.register(tool)
        if coordination["message_board_enabled"]:
            from backend.tools.agent_message_board_tools import SUPPORTED_BOARD_BACKENDS, message_board_tools

            if coordination["message_board_backend"] in SUPPORTED_BOARD_BACKENDS:
                for tool in message_board_tools():
                    registry.register(tool)
    elif coordination["enabled"]:
        for tool in (
            SpawnAgentV1Tool(task_tool),
            SendInputTool(),
            ResumeAgentTool(),
            WaitAgentV1Tool(config_snapshot, options=coordination),
            CloseAgentTool(),
        ):
            registry.register(tool)

    bootstrap = _current_bootstrap()
    file_memory = bootstrap.file_memory if bootstrap else None
    if file_memory and config_snapshot.feature_flags.enabled("memories"):
        from backend.tools.memory_tools import (
            MemoryAddAdHocNoteTool,
            MemoryListTool,
            MemoryReadTool,
            MemorySearchTool,
        )

        registry.register(MemoryAddAdHocNoteTool(file_memory))
        registry.register(MemoryListTool(file_memory))
        registry.register(MemoryReadTool(file_memory))
        registry.register(MemorySearchTool(file_memory))


    # --- Image generation (`image_gen.imagegen`) ---
    if config_snapshot.feature_flags.enabled("image_generation"):
        from backend.tools.image_generation_tool import GenerateImageTool

        registry.register(GenerateImageTool())

    from backend.tools.web_tools import WebSearchTool
    registry.register(WebSearchTool(llm_provider))

    # --- Official MCP resource tools (3 tools only: spec_plan.rs:1328-1337) ---
    effective_mcp_manager = (
        bootstrap.get_mcp_manager_for_workspace(resolved_workspace_root)
        if mcp_manager is MCP_MANAGER_UNSET and bootstrap is not None
        else None if mcp_manager is MCP_MANAGER_UNSET else mcp_manager
    )
    from backend.tools.mcp_tools import (
        ListMcpResourceTemplatesTool,
        ListMcpResourcesTool,
        ReadMcpResourceTool,
    )
    registry.register(ListMcpResourcesTool(effective_mcp_manager))
    registry.register(ReadMcpResourceTool(effective_mcp_manager, artifact_store))
    registry.register(ListMcpResourceTemplatesTool(effective_mcp_manager))

    if skill_manager is not None:
        from backend.tools.skill_tools import bind_skill_tools

        bind_skill_tools(registry, skill_manager)

    from backend.tools.tool_search import ToolSearchTool
    tool_search = ToolSearchTool(registry)
    registry.register(tool_search)

    if include_legacy_tools:
        register_legacy_compat_tools(
            registry,
            artifact_store,
            resolved_workspace_root=resolved_workspace_root,
            config_snapshot=config_snapshot,
            task_tool=task_tool,
            effective_mcp_manager=effective_mcp_manager,
            llm_provider=llm_provider,
        )

    for command_definition in get_builtin_command_catalog():
        registry.register_command(command_definition["name"], command_definition)

    if effective_mcp_manager is not None:
        from backend.feature_flags import load_non_prefixed_mcp_tool_names_config

        layer_stack = getattr(config_snapshot, "config_layer_stack", None)
        effective_settings = layer_stack.effective_config() if layer_stack is not None else {}
        managed_reqs = layer_stack.requirements.feature_requirements if layer_stack is not None else None
        non_prefixed_feature = load_non_prefixed_mcp_tool_names_config(
            effective_settings,
            managed_requirements=managed_reqs,
        )
        non_prefixed_cfg = bool(getattr(config_snapshot, "mcp_non_prefixed_tool_names", False))
        non_prefixed_all = non_prefixed_cfg or (
            non_prefixed_feature.enabled and not non_prefixed_feature.server_names
        )
        non_prefixed_servers = (
            frozenset(non_prefixed_feature.server_names)
            if non_prefixed_feature.enabled and non_prefixed_feature.server_names
            else frozenset()
        )
        register_mcp_tools(
            registry,
            effective_mcp_manager,
            artifact_store,
            use_mcp_prefix=False if non_prefixed_all else None,
            non_prefixed_servers=non_prefixed_servers,
        )

    return registry



def register_mcp_tools(
    registry: ToolRegistry,
    mcp_manager: Any,
    artifact_store: ArtifactStore,
    *,
    prepare_call=None,
    use_mcp_prefix: bool | None = None,
    non_prefixed_servers: frozenset[str] = frozenset(),
) -> None:
    """Register connected MCP servers' tools as MCPToolProxy instances."""
    from backend.mcp.registry import MCPToolRegistry

    get_all_tools = getattr(mcp_manager, "get_all_tools", None)
    get_client = getattr(mcp_manager, "get_client", None)
    if not callable(get_all_tools) or not callable(get_client):
        return

    resolved_use_prefix = use_mcp_prefix
    if resolved_use_prefix is None:
        manager_pref = getattr(mcp_manager, "use_mcp_prefix", None)
        if isinstance(manager_pref, bool):
            resolved_use_prefix = manager_pref
        else:
            env_non_prefixed = os.environ.get("MINICODE_MCP_NON_PREFIXED_TOOL_NAMES", "").strip().lower()
            resolved_use_prefix = env_non_prefixed not in {"1", "true", "yes", "on"}

    mcp_registry = MCPToolRegistry(
        registry,
        artifact_store=artifact_store,
        mcp_manager=mcp_manager,
        prepare_call=prepare_call,
        use_mcp_prefix=resolved_use_prefix,
        non_prefixed_servers=non_prefixed_servers,
    )
    for server_name, tools in (get_all_tools() or {}).items():
        client = get_client(server_name)
        if not tools:
            continue
        mcp_registry.register_server_tools(server_name, tools, client)
