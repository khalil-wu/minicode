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
from backend.tools.agent_tools import RequestUserInputTool, BriefTool, ReadArtifactTool, TaskStatusTool, TaskStopTool, TaskTool
from backend.tools.agent_artifact_tools import PresentFileTool
from backend.tools.apply_patch import ApplyPatchTool
from backend.tools.browser_control_tool import BrowserControlTool
from backend.tools.command_tool import ExecCommandTool, RunCommandTool
from backend.tools.code_execution import ToolExecTool, ToolWaitTool
from backend.tools.context_window_tools import GetContextRemainingTool, NewContextTool
from backend.agent.context_window import ContextWindowConfig
from backend.tools.file_tools import (
    EditFileTool,
    ListFilesTool,
    ReadFileTool,
    WriteFileTool,
)
from backend.tools.monitor_tool import MonitorTool, WriteStdinTool
from backend.tools.request_permissions import RequestPermissionsTool
from backend.tools.notebook_tool import NotebookEditTool
from backend.tools.registry import ToolRegistry
from backend.tools.search_tools import GrepFilesTool, GlobFilesTool
from backend.tools.sleep_tool import CurrentTimeTool, SleepTool
from backend.tools.swarm_tools import (
    FollowupTaskTool,
    MessageListTool,
    SendMessageTool,
    SourceSendMessageTool,
    TaskCreateTool,
    TaskGetTool,
    TaskListTool,
    TaskOutputTool,
    TaskUpdateTool,
    TeamCreateTool,
    TeamDeleteTool,
    TeamListTool,
)
from backend.tools.terminal_tools import ReadTerminalTool

logger = logging.getLogger(__name__)
_WORKSPACE_ROOT_UNSET = object()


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
) -> ToolRegistry:
    """
    Build the default tool registry (DESIGN.md section 8.2).

    Built-in tools:
      read_file / write_file / edit_file / list_files - file operations
      grep_files    - search
      run_command   - command execution
      request_user_input - structured root-thread questions
      read_artifact - read artifact
      memory_list / memory_read / memory_search / memory_add_ad_hoc_note

    MCP tools are registered dynamically after connection.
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

    registry.register(ReadFileTool(artifact_store))
    if config_snapshot.feature_flags.enabled("view_image", True):
        from backend.tools.view_image import ViewImageTool

        registry.register(ViewImageTool())
    registry.register(WriteFileTool())
    registry.register(EditFileTool())
    registry.register(ApplyPatchTool())
    registry.register(ListFilesTool())
    registry.register(NotebookEditTool())
    if config_snapshot.feature_flags.enabled("multi_env_copy_file"):
        from backend.tools.multi_env_copy_file import MultiEnvCopyFileTool

        registry.register(MultiEnvCopyFileTool())
    if config_snapshot.feature_flags.enabled("deferred_executor"):
        from backend.tools.wait_for_environment import WaitForEnvironmentTool

        registry.register(WaitForEnvironmentTool())

    registry.register(GrepFilesTool())
    registry.register(GlobFilesTool())

    registry.register(RunCommandTool(artifact_store))
    registry.register(ExecCommandTool(artifact_store))
    registry.register(ToolExecTool())
    registry.register(ToolWaitTool())
    if utility_gates["clock__sleep"]:
        registry.register(SleepTool())
    registry.register(MonitorTool())
    registry.register(WriteStdinTool())
    from backend.tools.terminal_tools import ReadThreadTerminalTool
    registry.register(ReadTerminalTool())
    registry.register(ReadThreadTerminalTool())

    if utility_gates["request_user_input"]:
        registry.register(RequestUserInputTool(default_mode_enabled=config_snapshot.feature_flags.enabled("default_mode_request_user_input")))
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
    registry.register(BriefTool())
    from backend.tools.goal_tools import GoalTool
    for name in ("create_goal", "get_goal", "update_goal"):
        if utility_gates[name]:
            registry.register(GoalTool(name, config_snapshot))
    from backend.tools.agent_user_tools import RequestUserInputAsyncTool, SendMessageToUserAsyncTool
    if utility_gates["clock__curr_time"]:
        registry.register(CurrentTimeTool())
    if utility_gates["request_user_input_async"]:
        registry.register(RequestUserInputAsyncTool())
    if utility_gates["send_message_to_user_async"]:
        registry.register(SendMessageToUserAsyncTool())
    registry.register(
        ReadArtifactTool(
            artifact_store,
            attachment_store=get_attachment_store(),
        )
    )
    registry.register(PresentFileTool())
    from backend.tools.realtime_tools import EndRealtimeVoiceCallTool, CaptureScreenContextTool, TransferVoiceCallTool
    registry.register(EndRealtimeVoiceCallTool())
    registry.register(CaptureScreenContextTool())
    registry.register(TransferVoiceCallTool())
    from backend.tools.thread_resource_tools import ThreadResourceTool
    for name in (
        "list_artifacts",
        "attach_artifact",
        "remove_artifact",
        "list_attachments",
        "create_attachment",
        "remove_attachment",
    ):
        registry.register(ThreadResourceTool(name))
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
    registry.register(task_tool)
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
    coordination = source_agent_options(config_snapshot)
    if coordination["enabled"] and coordination["version"] == "v2":
        for tool in (SpawnAgentTool(task_tool), ListAgentsTool(), WaitAgentTool(config_snapshot), InterruptAgentTool()):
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
    if coordination["enabled"]:
        registry.register(TaskStopTool())
        registry.register(TaskStatusTool())
        send_message_tool = SourceSendMessageTool() if coordination["version"] == "v2" else SendMessageTool()
        registry.register(send_message_tool)
        registry.register(FollowupTaskTool())
        registry.register(MessageListTool())
        registry.register(TaskCreateTool())
        registry.register(TaskListTool())
        registry.register(TaskGetTool())
        registry.register(TaskUpdateTool())
        registry.register(TaskOutputTool())
        registry.register(TeamCreateTool())
        registry.register(TeamListTool())
        registry.register(TeamDeleteTool())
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

    from backend.tools.web_tools import WebFetchTool, WebSearchTool
    registry.register(WebFetchTool(artifact_store))
    from backend.tools.image_generation_tool import GenerateImageTool
    from backend.tools.hatch_pet_tool import HatchPetTool
    registry.register(HatchPetTool())
    if config_snapshot.feature_flags.enabled("image_generation"):
        registry.register(GenerateImageTool())
    registry.register(WebSearchTool(llm_provider))
    if config_snapshot.feature_flags.enabled("browser_use"):
        registry.register(BrowserControlTool())

    from backend.tools.ast_tools import GoToDefinitionTool, FindReferencesTool
    registry.register(GoToDefinitionTool())
    registry.register(FindReferencesTool())

    from backend.tools.lsp_tools import (
        LSPGoToDefinitionTool,
        LSPFindReferencesTool,
        LSPHoverTool,
        LSPDocumentSymbolsTool,
    )
    registry.register(LSPGoToDefinitionTool())
    registry.register(LSPFindReferencesTool())
    registry.register(LSPHoverTool())
    registry.register(LSPDocumentSymbolsTool())

    from backend.tools.git_tools import GitStatusTool, GitDiffTool, GitLogTool, GitCommitTool
    registry.register(GitStatusTool(resolved_workspace_root))
    registry.register(GitDiffTool(resolved_workspace_root))
    registry.register(GitLogTool(resolved_workspace_root))
    registry.register(GitCommitTool(resolved_workspace_root))

    from backend.tools.fuzzy_search_tool import FuzzySearchTool
    registry.register(FuzzySearchTool(resolved_workspace_root))

    from backend.tools.worktree_tools import (
        ListWorktreesTool,
        CreateWorktreeTool,
        GetWorktreeCreationStatusTool,
        RemoveWorktreeTool,
        SnapshotWorktreeTool,
        RestoreWorktreeTool,
        ListWorktreeSnapshotsTool,
    )
    registry.register(ListWorktreesTool())
    registry.register(CreateWorktreeTool())
    registry.register(GetWorktreeCreationStatusTool())
    registry.register(RemoveWorktreeTool())
    registry.register(SnapshotWorktreeTool())
    registry.register(RestoreWorktreeTool())
    registry.register(ListWorktreeSnapshotsTool())

    from backend.tools.preview_tool import PreviewServerTool
    registry.register(
        PreviewServerTool(
            workspace_root=(
                str(resolved_workspace_root)
                if resolved_workspace_root is not None
                else None
            )
        )
    )

    from backend.tools.plan_tool import EnterPlanModeTool, ExitPlanModeTool, UpdatePlanTool
    from backend.tools.schedule_cron_tool import (
        ScheduleCronTool,
        ScheduleCronListTool,
        ScheduleCronDeleteTool,
    )
    if utility_gates["update_plan"]:
        registry.register(UpdatePlanTool())
    registry.register(ExitPlanModeTool(workspace_root=resolved_workspace_root))
    registry.register(EnterPlanModeTool(workspace_root=resolved_workspace_root))
    registry.register(ScheduleCronTool())
    registry.register(ScheduleCronListTool())
    registry.register(ScheduleCronDeleteTool())

    effective_mcp_manager = (
        bootstrap.get_mcp_manager_for_workspace(resolved_workspace_root)
        if mcp_manager is MCP_MANAGER_UNSET and bootstrap is not None
        else None if mcp_manager is MCP_MANAGER_UNSET else mcp_manager
    )
    from backend.tools.mcp_tools import (
        GetMcpPromptTool,
        ListMcpResourceNotificationsTool,
        ListMcpResourceTemplatesTool,
        ListMcpPromptsTool,
        ListMcpResourcesTool,
        ReadMcpResourceTool,
        SubscribeMcpResourceTool,
        UnsubscribeMcpResourceTool,
    )
    registry.register(ListMcpResourcesTool(effective_mcp_manager))
    registry.register(ReadMcpResourceTool(effective_mcp_manager, artifact_store))
    registry.register(ListMcpResourceTemplatesTool(effective_mcp_manager))
    registry.register(SubscribeMcpResourceTool(effective_mcp_manager))
    registry.register(UnsubscribeMcpResourceTool(effective_mcp_manager))
    registry.register(ListMcpResourceNotificationsTool(effective_mcp_manager))
    registry.register(ListMcpPromptsTool(effective_mcp_manager))
    registry.register(GetMcpPromptTool(effective_mcp_manager))
    if skill_manager is not None:
        from backend.tools.skill_tools import bind_skill_tools

        bind_skill_tools(registry, skill_manager)

    from backend.tools.tool_search import ToolSearchTool
    tool_search = ToolSearchTool(registry)
    registry.register(tool_search)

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
