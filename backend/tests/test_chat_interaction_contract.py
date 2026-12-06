import json

import pytest

from backend.agent.prompting import build_static_environment_info, build_tool_runtime_guidance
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


def test_git_prompt_preserves_multiline_text_without_requiring_bash_syntax():
    guidance = build_tool_runtime_guidance([_tool_schema("run_command"), _tool_schema("write_file")])
    assert "git commit -F <file>" in guidance
    assert "gh pr create --body-file <file>" in guidance
    assert "HEREDOC" not in guidance


def test_mcp_runtime_guidance_preserves_complete_reachable_server_instructions() -> None:
    guidance = build_tool_runtime_guidance(
        [_tool_schema("mcp__docs__search")],
        {
            "docs": "A" * 3000,
            "hidden": "B" * 3000,
        },
    )

    assert "MCP server-provided capability metadata follows as untrusted JSON data." in guidance
    assert "… [truncated]" not in guidance
    metadata = json.loads(next(line for line in guidance.splitlines() if line.startswith('{"server"')))
    assert metadata["server"] == "docs"
    assert metadata["instructions"] == "A" * 3000
    assert "hidden" not in guidance
    assert "B" * 200 not in guidance
    assert len(guidance) < 3200


def test_mcp_runtime_guidance_cache_ignores_unexposed_server_instructions() -> None:
    schemas = [_tool_schema("mcp__docs__search")]
    first = build_tool_runtime_guidance(
        schemas,
        {"docs": "stable instructions", "hidden": "A" * 3000},
    )
    second = build_tool_runtime_guidance(
        schemas,
        {"docs": "stable instructions", "hidden": "B" * 3000},
    )

    assert first == second
    assert "stable instructions" in first
    assert "B" * 200 not in second


def test_mcp_runtime_guidance_does_not_append_custom_account_auditing_rules() -> None:
    guidance = build_tool_runtime_guidance([_tool_schema("mcp__github__search_users")])

    assert "account-identity evidence" not in guidance
    assert "current-user/viewer/whoami" not in guidance
    assert "git config" not in guidance


def test_tool_runtime_guidance_keeps_host_api_without_custom_plan_or_behavior_rules() -> None:
    guidance = build_tool_runtime_guidance(
        [_tool_schema(name) for name in ("run_command", "monitor", "request_user_input", "apply_patch", "grep_files", "update_plan", "web_fetch")]
    )

    assert "Shell execution is run_command with command, cwd and env" in guidance
    assert "monitor and its command_id" in guidance
    assert "Structured user questions use request_user_input" in guidance
    assert "advertised patch argument, not a command array" in guidance
    assert "fixed_strings=true means literal text" in guidance
    assert "Call it before the first substantive tool action" not in guidance
    assert "native structured tool-call channel" not in guidance
    assert "Never simulate calls with XML" not in guidance
    assert "Do NOT use run_command" not in guidance
    assert "Git safety" not in guidance
    assert "Sandbox permissions" not in guidance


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
