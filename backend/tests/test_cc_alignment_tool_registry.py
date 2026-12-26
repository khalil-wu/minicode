from __future__ import annotations

import pytest

from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import load_feature_flags
from backend.services.tool_registry_factory import build_tool_registry
from backend.tools.toolsets import ToolsetPolicy


class _HostedSearchProvider:
    def supports_hosted_web_search(self) -> bool:
        return True

    def hosted_web_search_supports_blocked_domains(self) -> bool:
        return True


def _source_config(data=None, *, requirements=None):
    data = data or {}
    return AppConfig(llm=LLMSettings(provider="custom", model="registry-fixture", api_key="offline"),
        feature_flags=load_feature_flags(data, managed_requirements=requirements or {}),
        config_layer_stack=ConfigLayerStack((ConfigLayer(ConfigLayerSource("session_flags"), data),)))


@pytest.mark.parametrize("shell_enabled,unified_enabled", [(True, True), (True, False), (False, True), (False, False)])
def test_canonical_default_registry_respects_source_shell_authority(tmp_path, shell_enabled, unified_enabled):
    config = _source_config({"features": {"shell_tool": shell_enabled}},
        requirements={"unified_exec": unified_enabled})
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    try:
        registry = build_tool_registry(artifacts, config=config, workspace_root=tmp_path, mcp_manager=None)
        names = set(registry.list_tools())
        assert {"exec", "wait", "apply_patch"} <= names
        assert ("exec_command" in names) is shell_enabled
        assert ("write_stdin" in names) is (shell_enabled and unified_enabled)
        assert {"task", "task_status", "task_stop", "run_command", "monitor", "tool_exec", "tool_wait",
            "read_file", "list_files", "fuzzy_search", "web_fetch", "browser_control", "git_status", "preview_server",
            "create_worktree", "list_worktrees", "get_worktree_creation_status", "team_create",
            "schedule_cron", "schedule_cron_list", "schedule_cron_delete",
            "get_mcp_prompt", "subscribe_mcp_resource"}.isdisjoint(names)
        assert registry.get_tool_owner("exec") == "builtin"
        assert registry.get_tool_owner("apply_patch") == "builtin"
    finally:
        artifacts.shutdown()


@pytest.mark.parametrize("disable_direct_message", [False, True])
@pytest.mark.parametrize("wait_agent_enabled", [False, True])
def test_canonical_v2_registry_respects_captured_message_and_wait_gates(tmp_path, disable_direct_message, wait_agent_enabled):
    config = _source_config({"features": {"multi_agent_v2": {"enabled": True,
        "disable_direct_message": disable_direct_message, "wait_agent_enabled": wait_agent_enabled}}})
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    try:
        registry = build_tool_registry(artifacts, config=config, workspace_root=tmp_path, mcp_manager=None)
        names = set(registry.list_tools())
        assert {"spawn_agent", "list_agents", "interrupt_agent"} <= names
        assert ("send_message" in names) is (not disable_direct_message)
        assert ("followup_task" in names) is (not disable_direct_message)
        assert ("wait_agent" in names) is wait_agent_enabled
        assert "task" not in names
        snapshot = registry.get_tool("spawn_agent").task_tool._schema_config
        assert snapshot.llm is config.llm
        assert snapshot.feature_flags is config.feature_flags
    finally:
        artifacts.shutdown()


@pytest.mark.parametrize("supports_search", [False, True])
def test_mcp_bridge_tools_share_the_admitted_search_capability(tmp_path, supports_search) -> None:
    """Source resource tools remain core; optional bridges follow discovery."""

    registry = build_tool_registry(
        ArtifactStore(storage_dir=tmp_path / "artifacts"),
        llm_provider=_HostedSearchProvider(),
    )
    mcp_names = {name for name in registry.list_tools() if "mcp" in name}
    assert mcp_names, "expected MCP bridge tools to be registered"
    resource_names = {"list_mcp_resources", "read_mcp_resource", "list_mcp_resource_templates"}

    policy = ToolsetPolicy(supports_search_tool=supports_search)
    direct_names = {schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=policy)}
    if supports_search:
        assert mcp_names & direct_names == resource_names
    else:
        assert mcp_names <= direct_names

    views = {view.name: view for view in registry.build_schema_views(toolset_policy=policy)}
    for name in mcp_names:
        assert views[name].exposure == ("core" if name in resource_names else "deferred"), name
        assert views[name].direct is (name in resource_names or not supports_search), name
        assert views[name].schema_available is True, name

    # The async-agent availability filter admits the whole "mcp" toolset, so
    # bridge tools must remain name-activated members of the default toolset.
    assert {
        name for name in mcp_names if registry.get_tool_spec(name).toolset == "mcp"
    } == set()
