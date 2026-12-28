import json

import pytest

from backend.agent.prompting import build_static_environment_info
from backend.config import AgentSettings
from backend.config import PermissionSettings
from backend.permissions.checker import PermissionChecker, check_permission_level
from backend.permissions.context import PermissionContext
from backend.tools.base import PermissionLevel
from backend.tools.agent_tools import TaskTool
from backend.tools.agent_user_tools import RequestUserInputTool
from backend.tools.edit_file import EditFileTool
from backend.tools.agent_artifact_tools import ReadArtifactTool
from backend.tools.command_tool import RunCommandTool
from backend.tools.search_tools import GlobFilesTool, GrepFilesTool
from backend.tools.apply_patch import ApplyPatchTool
from backend.tools.web_tools import WebFetchTool, WebSearchTool
from backend.tools.write_file import WriteFileTool
from backend.artifact.store import ArtifactStore
from backend.tools.read_file import ReadFileTool
from backend.tools.list_files import ListFilesTool
from backend.tools.plan_tool import UpdatePlanTool
from backend.tools.tool_search import ToolSearchTool


def _tool_schema(name: str):
    return {"type": "function", "function": {"name": name}}


class _HostedSearchProvider:
    def supports_hosted_web_search(self) -> bool:
        return True

    def hosted_web_search_supports_blocked_domains(self) -> bool:
        return True


def test_agent_text_streaming_is_enabled_by_default():
    assert AgentSettings().live_text_streaming is True


def test_mcp_namespace_preserves_complete_server_instructions_without_custom_rules():
    from types import SimpleNamespace
    from backend.mcp.client import MCPToolDef
    from backend.mcp.registry import MCPToolProxy

    instructions = "A" * 3000
    proxy = MCPToolProxy("docs", MCPToolDef("search", "Search docs"),
        SimpleNamespace(instructions=instructions))
    schema = proxy.model_schema().to_openai_tool()
    assert schema["_minicode_namespace"]["description"] == instructions
    assert schema["function"]["description"] == "Search docs"
    assert "account-identity evidence" not in json.dumps(schema)
    assert "current-user/viewer/whoami" not in json.dumps(schema)


def test_host_tool_schema_owns_usage_guidance_without_custom_developer_rules():
    tool = GrepFilesTool()
    assert "fixed_strings=true" in tool.model_description()
    assert tool.model_schema().parameters["properties"]["fixed_strings"]["type"] == "boolean"
    from backend.agent.context import ContextBuilder
    from backend.agent.state import AgentState
    import asyncio

    state = AgentState(user_message="Search the workspace")
    context = ContextBuilder()
    asyncio.run(context.start_turn(state.user_message, state))
    messages = asyncio.run(context.build(state))
    assert all("Host tool API:" not in str(message.content) for message in messages)
    assert all("<tool_runtime_context>" not in str(message.content) for message in messages)


def test_update_plan_does_not_require_permission_prompt():
    checker = PermissionChecker(PermissionSettings())
    args = {"plan": [{"step": "检查状态", "status": "in_progress"}]}
    tool = UpdatePlanTool()

    assert check_permission_level(
        checker,
        "update_plan",
        args=args,
        context=PermissionContext(mode="confirm"),
        tool=tool,
    ) == PermissionLevel.AUTO
    assert check_permission_level(
        checker,
        "update_plan",
        args=args,
        context=PermissionContext(mode="plan"),
        tool=tool,
    ) == PermissionLevel.ALWAYS_DENY


def test_request_user_input_model_schema_is_minimal() -> None:
    schema = RequestUserInputTool().model_schema()

    assert "one to three short questions" in schema.description and "Plan mode" in schema.description
    assert set(schema.parameters["properties"].keys()) == {"questions"}
    assert schema.parameters["required"] == ["questions"]


def test_write_file_model_schema_hides_runtime_guard_field() -> None:
    schema = WriteFileTool().model_schema()

    assert set(schema.parameters["properties"].keys()) == {"file_path", "content"}
    assert schema.parameters["required"] == ["file_path", "content"]


def test_edit_file_model_schema_exposes_replace_all() -> None:
    schema = EditFileTool().model_schema()

    # replace_all has to reach the model or a rename becomes one call per
    # occurrence. expected_hash stays out: the runtime injects the read-time
    # hash so the model never supplies it.
    assert set(schema.parameters["properties"].keys()) == {
        "file_path",
        "old_string",
        "new_string",
        "replace_all",
    }
    assert schema.parameters["required"] == ["file_path", "old_string", "new_string"]


def test_web_tool_model_schemas_hide_optional_tuning_fields() -> None:
    artifact_store = ArtifactStore()
    fetch_schema = WebFetchTool(artifact_store).model_schema()
    search_schema = WebSearchTool(_HostedSearchProvider()).model_schema()

    # prompt drives the large-page summary, so it is not optional tuning.
    assert set(fetch_schema.parameters["properties"].keys()) == {"url", "prompt"}
    assert fetch_schema.parameters["required"] == ["url", "prompt"]
    assert set(search_schema.parameters["properties"].keys()) == {
        "query",
        "allowed_domains",
        "blocked_domains",
    }
    assert search_schema.parameters["required"] == ["query"]


def test_search_tool_model_schemas_expose_named_search_parameters() -> None:
    glob_schema = GlobFilesTool().model_schema()
    grep_schema = GrepFilesTool().model_schema()

    # OpenAI payload normalization stamps additionalProperties=false on every
    # object, so a parameter missing from the model-facing schema is rejected
    # rather than ignored. The model sees named fields while the executor also
    # accepts the historical short flag aliases.
    assert set(glob_schema.parameters["properties"].keys()) == {'pattern', 'path', 'head_limit', 'offset'}
    assert glob_schema.parameters["required"] == ["pattern"]
    assert set(grep_schema.parameters["properties"].keys()) == {'pattern', 'path', 'glob', 'type', 'output_mode', 'case_insensitive', 'line_numbers', 'after_context', 'before_context', 'context', 'multiline', 'head_limit', 'offset', 'fixed_strings'}
    assert grep_schema.parameters["required"] == ["pattern"]


def test_common_direct_tool_model_descriptions_stay_short() -> None:
    artifact_store = ArtifactStore()

    patch_description = ApplyPatchTool().model_schema().description
    assert "actual newlines" in patch_description
    assert "*** Begin Patch" in patch_description and "*** End Patch" in patch_description
    read_description = ReadFileTool(artifact_store).model_schema().description
    assert read_description.startswith("Read a text file with line numbers and content_hash.")
    assert "grep_files" in read_description and "start_line/end_line" in read_description
    assert "full-file hash for editing when available" in read_description
    assert "read the saved output" in read_description
    assert len(read_description) < 400
    assert ListFilesTool().model_schema().description == "List files and directories to inspect project structure."
    assert ReadArtifactTool(artifact_store).model_schema().description == (
        "Read full content by artifact_id or a shown MiniCode persisted-result cache filename."
    )
    command_description = RunCommandTool(artifact_store).model_schema().description
    assert command_description.startswith("Execute a shell command")
    assert "sandbox" in command_description.lower()
    search_description = WebSearchTool(_HostedSearchProvider()).model_schema().description
    assert search_description.startswith("Search the web and return candidate titles, URLs, and snippets.")
    assert "allowed_domains" in search_description
    assert "hosted search" in search_description and "TAVILY_API_KEY" in search_description
    assert "tool_search" in search_description
    assert len(search_description) < 400
    discovery = ToolSearchTool().model_schema().description
    assert "BM25" in discovery and "deferred tool metadata" in discovery
    assert "next model call" in discovery and "select:" not in discovery
    assert "For MCP tool discovery, always use `tool_search`" in discovery
    assert "instead of `list_mcp_resources` or `list_mcp_resource_templates`" in discovery


def test_openai_strict_is_only_advertised_for_strict_compatible_tool_schemas() -> None:
    artifact_store = ArtifactStore()

    # Optional fields keep their established omission semantics, matching
    # Codex's strict:false tools instead of being rewritten as required.
    assert "strict" not in EditFileTool().model_schema().to_openai_tool()["function"]
    assert "strict" not in ReadFileTool(artifact_store).model_schema().to_openai_tool()["function"]

    # Fully required schemas may still use provider-side strict validation.
    assert ApplyPatchTool().model_schema().to_openai_tool()["function"]["strict"] is True


def test_task_model_schema_exposes_parallel_delegation() -> None:
    tool = TaskTool(artifact_store=ArtifactStore())
    parameters = tool.model_schema().parameters

    assert parameters["properties"]["parallel_tasks"]["minItems"] == 2
    parallel_properties = parameters["properties"]["parallel_tasks"]["items"]["properties"]
    assert {
        "model",
        "reasoning_effort",
        "cancel_with_parent",
        "detach_from_parent",
        "read_only",
        "write_scope",
        "isolation",
    } <= set(parallel_properties)
    def argument_contract(value):
        if isinstance(value, dict):
            return {key: argument_contract(item) for key, item in value.items() if key != "description"}
        if isinstance(value, list):
            return [argument_contract(item) for item in value]
        return value
    assert argument_contract(tool.model_schema().parameters) == argument_contract(parameters)
    assert {tuple(item["required"]) for item in parameters["anyOf"]} == {
        ("description", "prompt"),
        ("description", "prompt", "name"),
        ("parallel_tasks",),
    }


def test_run_command_model_schema_exposes_execution_policy_controls() -> None:
    schema = RunCommandTool(ArtifactStore()).model_schema()

    assert set(schema.parameters["properties"].keys()) == {
        "command",
        "cwd",
        "env",
        "run_in_background",
        "yield_time_ms",
        "max_chars",
        "max_output_tokens",
        "timeout",
        "description",
        "sandbox_permissions",
        "additional_permissions",
        "prefix_rule",
        "justification",
        "shell",
        "login",
        "tty",
    }
    assert schema.parameters["required"] == ["command"]
    assert schema.parameters["properties"]["sandbox_permissions"]["enum"] == [
        "use_default", "require_escalated", "with_additional_permissions",
    ]
    assert schema.parameters["properties"]["additional_permissions"]["type"] == "object"
    assert schema.parameters["properties"]["prefix_rule"]["items"] == {"type": "string"}


@pytest.mark.parametrize("pwsh_path,host_shell", [(r"C:\Program Files\PowerShell\7\pwsh.exe", "PowerShell 7"),
    (None, "Windows PowerShell 5.1")])
def test_windows_environment_prompt_matches_run_command_shell(monkeypatch, pwsh_path, host_shell) -> None:
    from types import SimpleNamespace
    from unittest.mock import Mock
    from backend.agent import prompting

    discovery = Mock(return_value=pwsh_path)
    monkeypatch.setattr(prompting, "sys", SimpleNamespace(platform="win32",
        getwindowsversion=lambda: SimpleNamespace(platform_version=(10, 0, 26100))))
    monkeypatch.setattr(prompting, "shutil", SimpleNamespace(which=discovery))

    environment = build_static_environment_info()

    assert "Windows 10.0.26100 (platform win32)" in environment
    assert "command syntax is PowerShell" in environment
    assert "sandbox changes permissions/network" in environment
    assert f"run_command uses host {host_shell}" in environment
    discovery.assert_called_once_with("pwsh.exe")
    assert "cwd and env fields" in environment
    assert "Windows command contract" not in environment
    assert "NAME=value command" not in environment
    assert "retry once" not in environment
    assert "Knowledge cutoff" not in environment
    assert "Git Bash (POSIX sh)" not in environment
