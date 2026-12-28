import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.config_requirements import ConfigRequirements
from backend.feature_flags import load_feature_flags
from backend.mcp.manager import MCPServerManager
from backend.plugins.manager import PluginManager
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.services import feature_flag_settings_service as flags_service
from backend.services import plugin_settings_service as plugins


def test_global_plugins_flag_reaches_later_skill_hook_extension_instruction_and_mcp_snapshots_without_erasing_installs(tmp_path, monkeypatch):
    from backend import config, config_helpers
    from backend.commands import plugins as commands
    from backend.extensions import capability_source

    settings = tmp_path / "settings.json"
    original = {"plugins": {"docs@local": {"enabled": True}}, "feature_flags": {"plugins": True}}
    settings.write_text(json.dumps(original), encoding="utf8")
    root = tmp_path / "installed" / "docs"
    manifest = root / ".minicode-plugin/plugin.json"
    manifest.parent.mkdir(parents=True)
    skill = root / "skills/lookup/SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\nname: lookup\ndescription: Read local documentation\n---\nOriginal skill instructions.\n", encoding="utf8")
    extension = root / "extensions/entry.py"
    extension.parent.mkdir(parents=True)
    extension.write_text("# Fixture extension; this test never executes it.\n", encoding="utf8")
    manifest.write_text(json.dumps({"name": "docs", "version": "1.0.0", "skills": "./skills",
        "hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "echo fixture"}]}]},
        "extensions": "./extensions/entry.py",
        "mcp_servers": {"lookup": {"transport": "stdio", "command": "fixture-server", "args": []}}}), encoding="utf8")
    requirements = ConfigRequirements()
    read = lambda: json.loads(settings.read_text(encoding="utf8"))
    stack = SimpleNamespace(requirements=requirements, fingerprint="fixture-policy", managed_policy_errors=(),
        effective_config=read, get_layers=lambda: [])
    stack_for = lambda **_kwargs: stack
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", settings)
    monkeypatch.setattr(config, "STATE_ROOT", tmp_path / "state")
    monkeypatch.setattr(config, "load_config_layer_stack", stack_for)
    monkeypatch.setattr(config, "get_config_requirements", lambda: requirements)
    monkeypatch.setattr(config, "_load_effective_settings_json", read)
    monkeypatch.setattr(plugins, "_load_settings_json", read)
    monkeypatch.setattr(commands, "default_plugin_roots", lambda: [root.parent])
    monkeypatch.setenv("MINICODE_PLUGINS_DIR", str(root.parent))
    monkeypatch.setattr(capability_source, "load_config_layer_stack", stack_for)
    monkeypatch.setattr(flags_service, "get_config_requirements", lambda: requirements)
    monkeypatch.setattr(flags_service, "_load_settings_json", read)
    monkeypatch.setattr(flags_service, "load_config", lambda: SimpleNamespace(feature_flags=load_feature_flags(read(), managed_requirements={})))
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda self: self._plugin_search_dirs())
    loader = SkillLoader()
    loader._config_stack = stack
    skills = SkillManager(loader)
    mcp = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=None)
    source = capability_source.ExtensionCapabilitySource(session_owner="fixture", owner_id="fixture-chat", workspace_root=None,
        project_trusted=False, on_model_change=lambda *_: None)
    captured = PluginManager(config_stack=stack).snapshot()
    enabled_fingerprint = source.fingerprint()

    def consumers():
        return {
            "skills": skills.snapshot(config_stack=stack).discover(),
            "hooks": plugins.load_enabled_plugin_hook_sources(config_stack=stack),
            "extensions": plugins.load_enabled_plugin_extension_sources(config_stack=stack),
            "instructions": plugins.resolve_enabled_plugin_mentions([{"path": "plugin://docs@local"}], config_stack=stack,
                connected_mcp_servers=["plugin:docs@local:lookup"]),
            "mcp": mcp._load_plugin_configs(config_stack=stack),
        }
    enabled = consumers()
    assert all(enabled.values())
    assert {skill.name for skill in enabled["skills"]} == {"docs:lookup"}
    assert {server.name for server in enabled["mcp"]} == {"plugin:docs@local:lookup"}
    assert enabled["instructions"][0]["mcp_server_names"] == ["plugin:docs@local:lookup"]
    hooks = []
    async def allowed(**kwargs):
        hooks.append(kwargs)
    changed = asyncio.run(flags_service.update_feature_flag_settings({"plugins": False}, settings_file=settings, config_change_hook=allowed))
    assert changed["effective"]["plugins"] == {"enabled": False}
    assert all(not value for value in consumers().values())
    assert source.fingerprint() != enabled_fingerprint
    # A captured in-flight inventory stays owned by its original turn.
    assert captured.enabled_plugins
    current = PluginManager(config_stack=stack)
    assert not current.enabled()
    assert current.resolve("docs@local") is None
    assert current.resolve("docs@local", require_enabled=False)["enabled"] is True
    assert read()["plugins"] == original["plugins"]
    assert manifest.exists() and skill.read_text(encoding="utf8").endswith("Original skill instructions.\n")
    asyncio.run(flags_service.update_feature_flag_settings({"plugins": True}, settings_file=settings, config_change_hook=allowed))
    assert all(consumers().values())
    assert len(hooks) == 2


@pytest.mark.asyncio
async def test_mid_turn_plugin_disable_blocks_plugin_mcp_and_preserves_plain_mcp(tmp_path, monkeypatch):
    from backend import config, config_helpers
    from backend.agent.run_context import RunContext
    from backend.commands import plugins as commands
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
    from backend.mcp.client import MCPToolDef
    from backend.mcp.manager import MCPServerConfig
    from backend.mcp.registry import MCPToolProxy
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.tests.harness.test_harness_mcp_services_regressions import MCPPeer, manager_fixture

    settings = tmp_path / "settings.json"
    settings.write_text(json.dumps({"plugins": {"docs@local": {"enabled": True}}, "feature_flags": {"plugins": True}}), encoding="utf8")
    root = tmp_path / "installed" / "docs"
    manifest = root / ".minicode-plugin/plugin.json"
    manifest.parent.mkdir(parents=True)
    manifest.write_text(json.dumps({
        "name": "docs",
        "version": "1.0.0",
        "mcp_servers": {"lookup": {"transport": "stdio", "command": "fixture-server", "args": []}},
    }), encoding="utf8")

    requirements = ConfigRequirements()
    read_cfg = lambda: json.loads(settings.read_text(encoding="utf8"))
    stack_for = lambda **_kwargs: ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(settings)), read_cfg()),))
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", settings)
    monkeypatch.setattr(config, "STATE_ROOT", tmp_path / "state")
    monkeypatch.setattr(config, "load_config_layer_stack", stack_for)
    monkeypatch.setattr(config, "get_config_requirements", lambda: requirements)
    monkeypatch.setattr(config, "_load_effective_settings_json", read_cfg)
    monkeypatch.setattr(plugins, "_load_settings_json", read_cfg)
    monkeypatch.setattr(commands, "default_plugin_roots", lambda: [root.parent])
    monkeypatch.setenv("MINICODE_PLUGINS_DIR", str(root.parent))

    plugin_peer = MCPPeer("plugin-lookup", [MCPToolDef("find", "Lookup", {"type": "object"})])
    plain_peer = MCPPeer("plain-tool", [MCPToolDef("ping", "Ping", {"type": "object"})])

    host_manager = manager_fixture(tmp_path)
    turn_manager = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path, source_manager=host_manager)
    host_manager._stored_auth_status = lambda _cfg: turn_manager._stored_auth_status(_cfg)
    plugin_cfg = MCPServerConfig(
        name="plugin:docs@local:lookup",
        command="fixture-server",
        source="plugin:docs@local",
        plugin_id="docs@local",
        plugin_server_name="lookup",
    )
    plain_cfg = MCPServerConfig(name="plain", command="plain-server", source="user")
    host_manager._create_client = lambda cfg, **kwargs: plugin_peer if cfg.name.startswith("plugin:") else plain_peer
    turn_manager._create_client = host_manager._create_client
    await host_manager.start_server(plugin_cfg)
    await host_manager.start_server(plain_cfg)
    await turn_manager.start_server(plugin_cfg)
    await turn_manager.start_server(plain_cfg)

    prepare_calls: list[str] = []

    async def prepare_call(server_name: str) -> None:
        prepare_calls.append(server_name)

    run_context = RunContext()
    tool_ctx = ToolExecutionContext(
        conversation_id="conv_plugin_test",
        permission=PermissionContext(),
        run_context=run_context,
    )
    cua_cfg = MCPServerConfig(
        name="cua_repl",
        command="cua",
        source="builtin:cua_repl:docs@local:lookup",
        plugin_id="docs@local",
        plugin_server_name="lookup",
    )
    await turn_manager.start_server(cua_cfg)

    plugin_proxy = MCPToolProxy("plugin:docs@local:lookup", plugin_peer.tools[0], turn_manager, manager=turn_manager, prepare_call=prepare_call)
    plain_proxy = MCPToolProxy("plain", plain_peer.tools[0], turn_manager, manager=turn_manager, prepare_call=prepare_call)
    cua_proxy = MCPToolProxy("cua_repl", MCPToolDef("js", "cua", {"type": "object"}), turn_manager, manager=turn_manager, prepare_call=prepare_call)

    # While enabled, plugin, CUA companion, and plain proxies all prepare cleanly.
    prepared_plugin = await plugin_proxy.prepare_for_execution(tool_ctx)
    assert await cua_proxy.prepare_for_execution(tool_ctx) is not None
    assert await plain_proxy.prepare_for_execution(tool_ctx) is not None
    prepare_calls.clear()

    # Disable plugin mid-turn and reload host MCP manager + invalidate active RunContext.
    settings.write_text(json.dumps({"plugins": {"docs@local": {"enabled": False}}, "feature_flags": {"plugins": True}}), encoding="utf8")
    host_manager.load_config = lambda: [plain_cfg]
    await host_manager.reload_config()
    run_context.invalidate_plugin_capabilities(stack_for())
    assert run_context.plugin_capabilities_changed is True
    assert run_context.plugin_mcp_dirty is True

    # Both fresh preparation and an already-prepared post-approval proxy fail closed without prepare_call or call_tool.
    with pytest.raises(ValueError, match="disabled"):
        await plugin_proxy.prepare_for_execution(tool_ctx)
    with pytest.raises(ValueError, match="disabled"):
        await prepared_plugin.prepare_for_execution(tool_ctx)
    rejected = await prepared_plugin.execute({}, context=tool_ctx)
    assert rejected.is_error is True
    cua_rejected = await cua_proxy.execute({}, context=tool_ctx)
    assert cua_rejected.is_error is True
    assert prepare_calls == []
    assert plugin_peer.calls == []

    # Non-plugin MCP remains unaffected on the same turn.
    plain_prepared = await plain_proxy.prepare_for_execution(tool_ctx)
    plain_result = await plain_prepared.execute({}, context=tool_ctx)
    assert plain_result.is_error is False
    assert len(plain_peer.calls) == 1


@pytest.mark.asyncio
async def test_session_refresh_skips_session_root_hook_conversation_lookup_and_invalidates_active_runs(tmp_path, monkeypatch):
    import uuid
    import pytest as _pytest
    from backend import config, config_helpers
    from backend.agent.run_context import RunContext
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
    from backend.conversations.repository import ConversationRepository
    from backend.hooks import manager as hook_manager_module
    from backend.hooks.manager import (
        get_hook_manager_for_session,
        load_hook_manager_for_workspace,
        register_hook_manager_for_session,
    )
    from backend.ws.agent_runner import SessionAgentRunnerMixin
    from backend.ws.run_manager import SessionRunManager

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    settings = tmp_path / "settings.json"
    settings.write_text(json.dumps({"plugins": {"docs@local": {"enabled": False}}}), encoding="utf8")
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(settings)), {"plugins": {"docs@local": {"enabled": False}}}),))
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", settings)
    monkeypatch.setattr(config, "load_config_layer_stack", lambda **_kwargs: stack)

    repo = ConversationRepository(tmp_path / "conversations")
    conv = repo.create_conversation(title="Active run", workspace_root=str(workspace))
    session_id = f"session_{uuid.uuid4().hex[:12]}"

    class _MinimalSession(SessionAgentRunnerMixin):
        def __init__(self) -> None:
            self.session_id = session_id
            self.conversation_repo = repo
            self.active_conversation_id = None
            self.is_connected = False
            self._extension_runtime_states = {}
            self.session_lifecycle = SimpleNamespace(
                workspace_root=workspace,
                workspace_root_for_conversation=lambda conversation: (
                    Path(conversation.workspace_root)
                    if getattr(conversation, "workspace_root", None)
                    else workspace
                ),
            )
            self.run_manager = SessionRunManager(self)

    session = _MinimalSession()
    initial_hooks = load_hook_manager_for_workspace(workspace, config_layer_stack=stack, session_id=session_id, owner_session_id=session_id)
    register_hook_manager_for_session(session_id, initial_hooks, owner_session_id=session_id, scope_kind="session")
    run_context = RunContext()
    session.run_manager._run_contexts[conv.id] = run_context
    try:
        report = await session.refresh_plugin_runtime_state(reason="plugin.settings")
        assert report["ok"] is True
        assert report["errors"] == []
        assert report["invalidated_runs"] == [conv.id]
        assert any(item["scope_id"] == session_id and item["scope_kind"] == "session" for item in report["refreshed_hooks"])
        refreshed = get_hook_manager_for_session(session_id, owner_session_id=session_id)
        assert refreshed is not None and refreshed.scope_kind == "session"
        assert run_context.plugin_capabilities_changed is True
        assert run_context.plugin_mcp_dirty is True
        assert run_context.plugin_capabilities_revision == 1
        assert run_context.plugin_capability_config is stack
    finally:
        session.run_manager.close_durable_queue()
        hook_manager_module._session_hook_managers.pop((session_id, session_id), None)


@pytest.mark.asyncio
async def test_turn_iteration_runtime_rebuilds_when_plugin_capabilities_invalidated(tmp_path, monkeypatch):
    from backend.agent.run_context import RunContext
    from backend.agent.turn_iteration_runtime import TurnIterationRuntime
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
    from backend.feature_flags import FeatureFlags
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.tools.registry import ToolRegistry
    from backend.tools.toolsets import ToolsetPolicy

    stale_stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(tmp_path / "stale.json")), {"features": {"plugins": True}}),))
    disabled_stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(tmp_path / "disabled.json")), {"features": {"plugins": False}}),))

    run_context = RunContext()
    run_context.environment_manager = SimpleNamespace()
    run_context.environment_capabilities = SimpleNamespace()
    run_context.network_step = SimpleNamespace()
    run_context.environment_prepared_turn_id = "turn_1"
    run_context.exec_policy_owner = SimpleNamespace(sources=())
    run_context.turn_environments = SimpleNamespace(primary=lambda: None)
    run_context.model_execution = SimpleNamespace(
        llm=None,
        model_info=None,
        config=SimpleNamespace(
            config_layer_stack=stale_stack,
            feature_flags=FeatureFlags({"plugins": True}),
            mcp_optional_startup_grace_ms=100,
            llm=SimpleNamespace(supports_search_tool=False),
            token_budget=SimpleNamespace(total=100_000, reserved_response_tokens=1_000),
        ),
    )
    run_context.invalidate_plugin_capabilities(disabled_stack)

    captured: dict[str, object] = {}

    async def fake_refresh(_rc, *, config_stack, feature_flags, **_kwargs):
        captured["config_stack"] = config_stack
        captured["plugins_enabled"] = feature_flags.enabled("plugins", True)
        return SimpleNamespace(skill_manager=SimpleNamespace())

    monkeypatch.setattr("backend.agent.environment_runtime.refresh_run_environment_capabilities", fake_refresh)
    monkeypatch.setattr("backend.network.runtime.prepare_environment_network_step", lambda **_kwargs: asyncio.sleep(0))
    monkeypatch.setattr("backend.mcp.node_repl.register_node_companion", lambda *_a, **_kw: asyncio.sleep(0))
    monkeypatch.setattr("backend.mcp.cua_repl.register_cua_companion", lambda *_a, **_kw: asyncio.sleep(0))
    monkeypatch.setattr("backend.agent.shell_version.shell_version_for_environment", lambda *_a, **_kw: asyncio.sleep(0, result="zsh"))
    monkeypatch.setattr("backend.tools.plugin_install.bind_plugin_install_tools", lambda *_a, **_kw: asyncio.sleep(0))
    monkeypatch.setattr("backend.agent.turn_iteration_runtime.derive_turn_tool_schema_state", lambda **_kwargs: SimpleNamespace(
        tool_schemas=[], tool_names=[], runtime_guidance="", deferred_tools_prompt_block="", model_catalog=None))

    registry = ToolRegistry()
    tool_ctx = ToolExecutionContext(conversation_id="conv_1", turn_id="turn_1", permission=PermissionContext(), run_context=run_context)
    llm = SimpleNamespace(
        _settings=SimpleNamespace(supports_search_tool=False),
        supports_hosted_web_search=lambda: False,
        hosted_web_search_supports_cached=lambda: False,
        supports_session_prewarm=False,
    )
    context = SimpleNamespace(
        _llm=llm,
        auto_compaction_disabled=True,
        token_budget_enabled=False,
        hook_manager=None,
        skill_manager=None,
        _context_window_source_config=None,
        bind_skill_manager=lambda *_a, **_kw: None,
        bind_llm=lambda *_a, **_kw: None,
        bind_budget=lambda *_a, **_kw: None,
        configure_context_window=lambda *_a, **_kw: None,
        bind_history_notes=lambda *_a, **_kw: None,
        configure_project_instructions=lambda *_a, **_kw: None,
        prepare_history_notes_thread_context=lambda **_kw: asyncio.sleep(0),
    )
    state = SimpleNamespace(loaded_deferred_tools=set(), disabled_tools=set(), prompt_context={}, tool_runtime_guidance="")
    turn_kernel = SimpleNamespace(
        refresh_live_permission_context=lambda: None,
        take_boundary_input=lambda **_kw: asyncio.sleep(0, result=SimpleNamespace(consumed_steer=None, has_new_input=False)),
        run_record=SimpleNamespace(agent_path="/root"),
    )
    runtime = TurnIterationRuntime(
        context=context,
        state=state,
        llm=llm,
        tool_registry=registry,
        permission_checker=SimpleNamespace(),
        tool_context=tool_ctx,
        turn_kernel=turn_kernel,
        metadata={"turn_id": "turn_1"},
        workspace_root=tmp_path,
        mcp_catalog=lambda _reg: asyncio.sleep(0, result=(1, {})),
        active_toolset_policy_factory=lambda *, permission_context: ToolsetPolicy(),
        populate_prompt_context=lambda **_kw: None,
        run_record=turn_kernel.run_record,
    )
    monkeypatch.setattr("backend.agent.turn_iteration_runtime.effective_toolset_policy", lambda **_kw: ToolsetPolicy())
    monkeypatch.setattr("backend.tools.environment_policy.policy_for_environment_snapshot", lambda p, *_a, **_kw: p)

    # Simplify remaining post-prepare steps not under test: stop right after bind_plugin_install_tools or run through prepare.
    await runtime.prepare(previous_tool_schema_state=None, initial_turn_pending=False, pending_turn_context=[])
    assert captured["config_stack"] is disabled_stack
    assert captured["plugins_enabled"] is False
    assert run_context.plugin_capabilities_changed is False
    assert run_context.plugin_mcp_dirty is False
    assert run_context.plugin_capabilities_applied_revision == 1
