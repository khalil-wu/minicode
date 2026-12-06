from __future__ import annotations

import pytest

from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import load_feature_flags
from backend.services import tool_registry_factory
from backend.services.tool_registry_factory import build_tool_registry
from backend.tools.tool_search import DeferredToolCatalog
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
            "read_file", "list_files", "web_fetch", "browser_control", "git_status", "preview_server",
            "create_worktree", "list_worktrees", "get_worktree_creation_status", "team_create",
            "schedule_cron", "get_mcp_prompt", "subscribe_mcp_resource"}.isdisjoint(names)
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


@pytest.mark.parametrize("version", ["v1", "v2"])
def test_explicit_legacy_registry_keeps_one_snapshot_delegate_and_existing_owners(tmp_path, monkeypatch, version):
    config = _source_config({"features": {"multi_agent": True, "multi_agent_v2": version == "v2", "browser_use": True}})
    loads = []
    def load_snapshot(*, cwd):
        loads.append(cwd)
        return config
    monkeypatch.setattr(tool_registry_factory, "load_config", load_snapshot)
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    try:
        registry = build_tool_registry(artifacts, workspace_root=tmp_path, mcp_manager=None, include_legacy_tools=True)
        spawn = registry.get_tool("spawn_agent" if version == "v2" else "multi_agent_v1__spawn_agent")
        assert loads == [tmp_path.resolve()]
        assert spawn.task_tool is registry.get_tool("task")
        snapshot = spawn.task_tool._schema_config
        assert snapshot.llm is config.llm
        assert snapshot.agent is config.agent
        assert spawn.task_tool._resolve_token_budget() is snapshot.token_budget
        assert spawn.task_tool._artifact_store is artifacts
        assert registry.get_tool("fuzzy_search").workspace_root == tmp_path.resolve()
        before = {name: (registry.get_tool(name), registry.get_tool_owner(name)) for name in registry.list_tools()}
        tool_registry_factory.register_legacy_compat_tools(registry, artifacts,
            resolved_workspace_root=tmp_path.resolve(), config_snapshot=snapshot, task_tool=spawn.task_tool)
        assert {name: (registry.get_tool(name), registry.get_tool_owner(name)) for name in registry.list_tools()} == before
        assert registry.get_tool_owner("exec") == "builtin"
        assert registry.get_tool_owner("task") == "legacy_compat"
        assert registry.get_tool_owner("run_command") == "legacy_compat"
        assert {"tool_exec", "tool_wait"} <= set(registry.list_tools())
    finally:
        artifacts.shutdown()


def test_cc_alignment_tools_are_registered_with_expected_visibility(tmp_path) -> None:
    registry = build_tool_registry(
        ArtifactStore(storage_dir=tmp_path / "artifacts"),
        llm_provider=_HostedSearchProvider(),
        include_legacy_tools=True,
    )

    for name in {"browser_control"}:
        assert registry.get_tool(name) is not None
    assert registry.get_tool("repl") is None
    assert registry.get_tool("skill_search") is None

    direct_names = {schema["function"]["name"] for schema in registry.get_schemas()}
    assert {
        "task",
        "task_status",
        "task_stop",
        "send_message",
        "list_files",
        "request_user_input",
        "web_search",
        "web_fetch",
    } <= direct_names
    deferred_names = {entry.name for entry in DeferredToolCatalog(registry).entries()}
    assert {"web_search", "web_fetch"}.isdisjoint(deferred_names)
    assert "skill_search" not in direct_names
    assert "repl" not in direct_names
    assert "team_memory_sync" not in direct_names
    assert "browser_control" in direct_names
    assert "tool_search" not in direct_names
    search_policy = ToolsetPolicy(supports_search_tool=True)
    search_direct = {schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=search_policy)}
    assert "browser_control" not in search_direct and "tool_search" in search_direct
    assert "browser_control" in {entry.name for entry in DeferredToolCatalog(registry, toolset_policy=search_policy).entries()}


def test_web_search_is_available_without_a_hosted_provider(tmp_path) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), include_legacy_tools=True)

    assert registry.get_tool("web_search") is not None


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

# Documentation placeholders that are deliberately not tool names: example
# artifact ids, example symbol names used in search/LSP docs, tool_search
# argument placeholders, and a result field returned by read_file.
_NON_TOOL_DOC_TOKENS = frozenset(
    {
        "art_a1b2c3d4",
        "content_hash",
        "run_agent",
        "run_agent_loop",
        "string_helper",
        "tool_a",
        "tool_b",
        "tool_name",
        "next_cursor",  # Output byte cursor returned by command/monitor results.
        "input_schema",  # WebMCP tool descriptor returned by webmcp_list_tools.
        # Result/runtime fields the model reads out of tool output rather than
        # passing in: code execution returns is_error and structured_content
        # (from MCP structuredContent), and the command tool reports its read
        # position as runtime_metadata["end_cursor"].
        "is_error",
        "structured_content",
        "pending_tools",
        "end_cursor",
        # Names in the code-execution JavaScript surface, not tool arguments:
        # the image()/audio() helpers take an image_block/audio_block (with a
        # media_type), and yield_control is a documented global alongside exit
        # and notify.
        "image_block",
        "audio_block",
        "media_type",
        "image_url",  # generatedImage() payload, not a registered tool name.
        "audio_url",  # audio() payload from the Source code execution surface.
        "file_system",  # Nested additional_permissions payload.
        "output_hint",  # Optional text accompanying generatedImage() output.
        "yield_control",
        "archived_worktree",  # Attachment type literal listed by list_worktrees.
        "environment_context",  # XML block tag referenced by environment/permission tools.
    }
)


def _schema_vocabulary(tool) -> set[str]:
    """Property names and enum values a tool may legitimately mention."""

    words: set[str] = set()

    def walk(node) -> None:
        if not isinstance(node, dict):
            return
        properties = node.get("properties")
        if isinstance(properties, dict):
            words.update(properties)
            for value in properties.values():
                walk(value)
        for value in node.get("enum", []) or []:
            if isinstance(value, str):
                words.add(value)
        for key in ("items", "additionalProperties"):
            walk(node.get(key))
        for key in ("anyOf", "oneOf", "allOf"):
            for value in node.get(key, []) or []:
                walk(value)

    for getter in ("model_schema", "get_schema"):
        try:
            schema = getattr(tool, getter)()
        except Exception:
            continue
        if schema is not None:
            walk(schema.parameters if isinstance(schema.parameters, dict) else {})
    return words


def _tool_facing_text(tool) -> str:
    texts = [str(getattr(tool, "description", "") or "")]
    for getter in ("model_description", "runtime_description"):
        try:
            texts.append(str(getattr(tool, getter)() or ""))
        except Exception:
            continue
    for getter in ("model_schema", "get_schema"):
        try:
            schema = getattr(tool, getter)()
        except Exception:
            continue
        if schema is None:
            continue
        texts.append(str(schema.description or ""))
        properties = (
            schema.parameters.get("properties")
            if isinstance(schema.parameters, dict)
            else None
        )
        if isinstance(properties, dict):
            for value in properties.values():
                if isinstance(value, dict):
                    texts.append(str(value.get("description") or ""))
    return "\n".join(texts)


def test_tool_descriptions_never_reference_a_nonexistent_tool(tmp_path) -> None:
    """A description that names a tool the registry lacks causes hallucinated calls.

    ``list_worktree_snapshots`` once instructed the model to "必须先显式调用
    save_worktree_snapshot" while the real tool is ``worktree_snapshot``; the
    model would have received "Tool does not exist" from the registry. Nothing
    else in the suite catches this, so pin it registry-wide.
    """

    import re

    registry = build_tool_registry(
        ArtifactStore(storage_dir=tmp_path / "artifacts"),
        llm_provider=_HostedSearchProvider(),
        include_legacy_tools=True,
    )
    real_tools = set(registry.list_tools())
    known_tool_names = set(real_tools)
    for name in real_tools:
        tool = registry.get_tool(name)
        for getter in ("get_schema", "model_schema"):
            try:
                schema = getattr(tool, getter)()
            except Exception:
                continue
            ns_name = str(getattr(schema, "namespace_tool_name", "") or "").strip() if schema is not None else ""
            if ns_name:
                known_tool_names.add(ns_name)
    vocabulary: set[str] = set()
    for name in real_tools:
        vocabulary |= _schema_vocabulary(registry.get_tool(name))

    offenders: dict[str, set[str]] = {}
    for name in sorted(real_tools):
        text = _tool_facing_text(registry.get_tool(name))
        for token in set(re.findall(r"\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b", text)):
            if token in known_tool_names or token in vocabulary:
                continue
            if token in _NON_TOOL_DOC_TOKENS:
                continue
            offenders.setdefault(token, set()).add(name)

    assert not offenders, (
        "tool-facing text mentions snake_case names that are neither a registered "
        "tool nor any tool's schema field/enum value. Either fix the name, or add "
        f"it to _NON_TOOL_DOC_TOKENS if it is a documentation example: {offenders}"
    )
