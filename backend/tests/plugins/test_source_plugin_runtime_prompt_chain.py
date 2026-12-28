"""Pinned native plugin capability owners through real MCP and Responses input."""
from __future__ import annotations

from copy import deepcopy
from dataclasses import replace
import json
from pathlib import Path
import sys

import pytest

from backend.agent.context import ContextBuilder, clone_context_builder
from backend.agent.environment_selection import TurnEnvironmentSnapshot
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.plugin_instructions import APPS_BODY, PLUGINS_REMOVAL_BODY, PLUGINS_REPLACEMENT_PREFIX
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.config import AppConfig, LLMSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import FeatureFlags
from backend.llm.base import LLMMessage
from backend.llm.model_runtime import ModelRuntime
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.llm.openai_adapter import OpenAIAdapter
from backend.mcp.environment_runtime import prepare_environment_capabilities
from backend.mcp.manager import MCPServerManager
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.skills.loader import SkillDiscoveryCache, SkillLoader
from backend.skills.manager import SkillManager
from backend.tests.models.test_model_runtime import _FakeAuthStorage
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint


PEER_SOURCE = '''import json, sys
tools = json.loads(sys.argv[1])
for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    method = request["method"]
    if method == "initialize":
        result = {"protocolVersion": request["params"]["protocolVersion"], "capabilities": {"tools": {}},
                  "serverInfo": {"name": "source-plugin-fixture", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": tools}
    else:
        result = {}
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
'''


def fixture_catalog(tmp_path, monkeypatch, *, capabilities="all", disabled_skills=False, enabled=True):
    from backend.services import plugin_settings_service as service
    from backend.commands import plugins as commands

    root = tmp_path / "plugins/docs"
    manifest = root / ".codex-plugin/plugin.json"
    manifest.parent.mkdir(parents=True)
    peer = tmp_path / "peer.py"
    peer.write_text(PEER_SOURCE)
    tool = {"name": "inspect", "description": "Inspect source fixture", "inputSchema": {"type": "object"},
            "annotations": {"readOnlyHint": True}}
    launch = {"transport": "stdio", "command": sys.executable, "args": ["-u", str(peer), json.dumps([tool])]}
    value = {"name": "docs", "version": "1.0.0", "interface": {"displayName": "Official Docs"}}
    if capabilities in {"all", "skills"}:
        value["skills"] = "./skills"
        target = root / "skills/workflow/SKILL.md"
        target.parent.mkdir(parents=True)
        target.write_text("---\nname: workflow\ndescription: Source workflow\n---\nOriginal workflow bytes.\n")
    if capabilities in {"all", "tools"}:
        value["mcpServers"] = {"lookup": launch}
    if capabilities == "all":
        value["apps"] = {"apps": {"Docs App": {"id": "docs-app"}}}
    if capabilities == "hooks":
        value["hooks"] = {"SessionStart": [{"hooks": [{"type": "command", "command": "echo fixture"}]}]}
    manifest.write_text(json.dumps(value))
    config = {"feature_flags": {"plugins": True, "plugin_skills": True, "apps": True},
              "plugins": {"docs@local": {"enabled": enabled}}}
    if disabled_skills:
        config["skills"] = {"config": [{"path": str(root / "skills/workflow/SKILL.md"), "enabled": False}]}
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), config),))
    monkeypatch.setenv("MINICODE_PLUGINS_DIR", str(root.parent))
    monkeypatch.setattr(commands, "default_plugin_roots", lambda: [root.parent])
    monkeypatch.setattr(service, "_load_settings_json", lambda: deepcopy(config))
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda loader: loader._plugin_search_dirs(loader._config_stack))
    loader = SkillLoader(tmp_path)
    loader._config_stack = stack
    skills = SkillManager(loader)
    skills.discover()
    source = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path,
        managed_settings_dir=tmp_path / "managed", requirements_path=tmp_path / "requirements.toml",
        feature_flags=FeatureFlags(config["feature_flags"]))
    return root, manifest, value, launch, stack, skills, source


async def runtime_owner(tmp_path, monkeypatch):
    root, manifest, value, launch, stack, skills, source = fixture_catalog(tmp_path, monkeypatch)
    apps = [{"name": "synthetic_link", "description": "Source synthetic App", "inputSchema": {"type": "object"},
        "_meta": {"connector_id": "docs-app", "connector_name": "Docs App", "synthetic_link": True},
        "annotations": {"readOnlyHint": True}}]
    (tmp_path / "mcp.json").write_text(json.dumps({"servers": {"codex_apps": {
        **launch, "args": [*launch["args"][:-1], json.dumps(apps)]}}}))
    configs = source.load_config(config_stack=stack, plugin_snapshot=skills._loader._plugin_snapshot)
    manager = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path,
        runtime_configs=tuple(configs), feature_flags=source._feature_flags, source_manager=source)
    manager.capture_plugin_runtime(source, skills, config_stack=stack)
    await manager.start_all()
    return root, manifest, stack, skills, source, manager


def prompt_owner(tmp_path, server, manager, stack, *, auth_mode="chatgpt", apps=True,
                 include_apps=True, include_app_usage=True, include_plugin_usage=True, model_messages=None, lite=False,
                 skills=None):
    adapter = OpenAIAdapter(LLMSettings(provider="openai", model="source-plugin-model", api_key="fixture",
        base_url=server.url, wire_api="responses", proxy_mode="direct", responses_websocket=False))
    adapter.configure_content_item_kinds(True)
    adapter.apply_model_request_policy(ModelRequestPolicy(model="source-plugin-model", use_responses_lite=lite))
    runtime = ModelRuntime(provider_configs={"openai": {"api": "openai-responses", "api_key": "fixture",
        "base_url": server.url, "models": [{"id": "source-plugin-model", "context_window": 100_000,
            "model_messages": model_messages, "include_apps_usage_instructions": include_app_usage,
            "include_plugin_usage_instructions": include_plugin_usage}]}})
    storage = _FakeAuthStorage()
    storage.set("openai", {"type": "oauth" if auth_mode != "api_key" else "api_key", "auth_mode": auth_mode,
        "access": "fixture", "refresh": "fixture", "expires": 4_102_444_800_000})
    runtime._auth_storage = storage
    cfg = AppConfig(llm=adapter._settings, feature_flags=FeatureFlags({"apps": apps, "plugins": True}),
                    config_layer_stack=stack, include_apps_instructions=include_apps)
    execution = ModelExecutionSnapshot(config=cfg, llm=adapter, provider="openai", model="source-plugin-model",
        model_runtime=runtime, model_info=runtime.get_model("openai", "source-plugin-model"))
    context = ToolExecutionContext(PermissionContext(mode="bypass", workspace_root=tmp_path), workspace_root=tmp_path,
        conversation_id="source-plugin-thread", turn_id="source-plugin-turn", model_execution=execution,
        run_context=RunContext(mcp_manager=manager, skill_manager=skills))
    builder = ContextBuilder(llm=adapter, workspace_root=tmp_path, conversation_id=context.conversation_id)
    builder.bind_tool_context(context)
    builder.bind_context_window_model(execution)
    if skills is not None:
        builder.bind_skill_manager(skills.clone_host_catalog(), tmp_path, config_stack=stack, turn_id=context.turn_id)
    return builder, context, adapter, runtime


def tagged(items, kind):
    return [item["content"][0]["text"] for item in items if kind in
        item.get("internal_chat_message_metadata_passthrough", {}).get("content_item_kinds", [])]


@pytest.mark.asyncio
@pytest.mark.parametrize("lite", [False, True])
async def test_real_mcp_selection_and_generic_lifecycle_reach_http_and_cold_restore(tmp_path, monkeypatch, lite):
    _, _, stack, skills, source, manager = await runtime_owner(tmp_path, monkeypatch)
    assert [tool.name for tool in manager.get_all_tools()["codex_apps"]] == ["synthetic_link"]
    from backend.plugins.app_connectors import installed_connector_runtime
    assert installed_connector_runtime(stack, manager.get_all_tools()["codex_apps"]) == []
    template = {"plugins": {"generic": {"intro": " catalog intro 😀\r\n", "usage_instructions": " catalog usage\r\n"},
        "selected": {"intro": " Selected {{ plugin_name }} ", "closing": " selected closing\r\n"}}}
    with RateEndpoint() as server:
        builder, context, adapter, runtime = prompt_owner(tmp_path, server, manager, stack,
            model_messages=template, lite=lite, skills=skills)
        state = AgentState(user_message="Use the plugin source.", workspace_root=tmp_path,
            prompt_context={"plugin_injections": [{"config_name": "docs@local", "display_name": "FORGED"}]})
        try:
            async def request(current=builder):
                messages = await current.build(state)
                before = deepcopy(messages)
                _ = [event async for event in adapter.stream_chat(messages, metadata={"thread_id": context.conversation_id})]
                assert messages == before
                return messages

            admitted = await builder.start_turn(state.user_message, state)
            assert admitted is not None
            builder.record_admitted_user_input(admitted, text=state.user_message, turn_id=context.turn_id,
                message_id="accepted-source-user", acceptance_order=17)
            first = await request()
            users = [(message.content, deepcopy(message.accepted_input), message.timestamp_ms)
                     for message in builder._history if message.is_user_input]
            assert len(users) == 1 and users[0][2] > 0
            accepted = users[0][1]
            assert {key: accepted[key] for key in ("message_id", "turn_id", "order", "single_text")} == {
                "message_id": "accepted-source-user", "turn_id": context.turn_id, "order": 17, "single_text": True}
            assert builder.admitted_user_text(admitted) == state.user_message
            before_preview = builder.export_snapshot()
            builder._render_prompt_messages(state, tmp_path)
            assert builder.export_snapshot() == before_preview
            await request()
            [first_wire, second_wire] = server.requests
            apps_body = "<apps_instructions>" + APPS_BODY + "</apps_instructions>"
            generic = "<plugins_instructions>\n## Plugins\n catalog intro 😀\r\n\n### How to use plugins\n catalog usage\r\n\n</plugins_instructions>"
            assert tagged(first_wire["input"], "apps.instructions") == [apps_body]
            assert tagged(first_wire["input"], "plugins.usage_instructions") == [generic]
            assert tagged(second_wire["input"], "plugins.usage_instructions") == [generic]
            [selected] = tagged(first_wire["input"], "plugins.instructions")
            assert selected.startswith(" Selected Official Docs ") and selected.endswith(" selected closing\r\n")
            assert "`docs:`" in selected and "`docs@local:`" not in selected
            assert "`plugin:docs@local:lookup`" in selected and "`Docs App`" in selected
            assert "search for its tools before falling back" in selected and "FORGED" not in selected
            catalogs = [item["content"][0]["text"] for item in first_wire["input"]
                if "<skills_instructions>" in item.get("content", [{}])[0].get("text", "")]
            assert catalogs and "docs:workflow" in catalogs[0] and "docs@local:workflow" not in catalogs[0]
            [skill] = builder.skill_manager.list_metas()
            assert skill.name == "docs:workflow" and skill.plugin_id == "docs@local"
            assert first_wire["input"] == second_wire["input"]
            [accepted_wire] = [item for item in first_wire["input"] if item.get("id") == accepted["model_item_id"]]
            assert accepted_wire["role"] == "user"
            assert len([m for m in builder._history if m.content_kind == "plugins.usage_instructions"]) == 1
            clone = clone_context_builder(builder)
            clone._usage_instruction_world_state["clone-only"] = True
            assert "clone-only" not in builder.export_snapshot()["world_state"]
            checkpoint = json.loads(json.dumps(builder.export_snapshot()))
            restored = ContextBuilder(llm=adapter, workspace_root=tmp_path, conversation_id=context.conversation_id)
            restored.load_snapshot(checkpoint)
            restored.bind_tool_context(context)
            restored.bind_context_window_model(context.model_execution)
            restored.bind_skill_manager(skills.clone_host_catalog(), tmp_path, config_stack=stack, turn_id=context.turn_id)
            await request(restored)
            assert tagged(server.requests[-1]["input"], "plugins.usage_instructions") == [generic]
            assert [(m.content, m.accepted_input, m.timestamp_ms) for m in restored._history if m.is_user_input] == users
            assert restored.export_snapshot()["world_state"] == checkpoint["world_state"]
            context.model_execution = replace(context.model_execution, model_info=replace(context.model_execution.model_info,
                extra={**context.model_execution.model_info.extra, "model_messages": {"plugins": {"generic": {
                    "intro": " changed intro\r\n", "usage_instructions": " changed usage\r\n"}}}}))
            restored.bind_context_window_model(context.model_execution)
            await request(restored)
            changed = tagged(server.requests[-1]["input"], "plugins.usage_instructions")
            assert len(changed) == 2 and PLUGINS_REPLACEMENT_PREFIX in changed[-1] and " changed intro\r\n" in changed[-1]
            from backend.conversations.context_delta import apply_context_snapshot_delta
            delta, _ = restored.export_snapshot_delta(checkpoint, since_revision=None)
            delta_restored = apply_context_snapshot_delta(checkpoint, json.loads(json.dumps(delta)))
            assert delta_restored["world_state"] == restored.export_snapshot()["world_state"]
            assert delta_restored["world_state"] != checkpoint["world_state"]
            assert delta_restored["history"] == restored.export_snapshot()["history"]
            context.run_context.mcp_servers_disabled = True
            await request(restored)
            retired = tagged(server.requests[-1]["input"], "plugins.usage_instructions")
            assert PLUGINS_REMOVAL_BODY in retired[-1] and len(retired) == 3
            context.run_context.mcp_servers_disabled = False
            await request(restored)
            assert len(tagged(server.requests[-1]["input"], "plugins.usage_instructions")) == 4
            # Native compaction discards retained fragments; the next build repairs
            # the checkpoint using the current catalogue without altering input.
            retained_users = [m for m in restored._history if m.is_user_input]
            restored._install_compacted_history([LLMMessage(role="assistant", content="source compaction"), *retained_users],
                removed_prefix=len(restored._history)-len(retained_users), recent_count=len(retained_users), restore_state=state)
            await request(restored)
            assert len(tagged(server.requests[-1]["input"], "plugins.usage_instructions")) == 1
            assert len(tagged(server.requests[-1]["input"], "apps.instructions")) == 1
            assert [(m.content, m.accepted_input, m.timestamp_ms) for m in restored._history if m.is_user_input] == users
            for wire in server.requests:
                assert [item for item in wire["input"] if item.get("id") == accepted["model_item_id"]] == [accepted_wire]
        finally:
            await adapter.aclose()
            runtime.retire()
            await manager.stop_all()
            await source.stop_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("auth_mode,apps,include_apps,include_app_usage,include_plugin_usage,mcp_disabled,app_expected,plugin_expected", [
    ("chatgpt", True, True, True, True, False, True, True),
    ("chatgptAuthTokens", True, True, True, True, False, True, True),
    ("headers", True, True, True, True, False, True, True),
    ("agentIdentity", True, True, True, True, False, True, True),
    ("personalAccessToken", True, True, True, True, False, True, True),
    ("api_key", True, True, True, True, False, False, True),
    ("bedrockApiKey", True, True, True, True, False, False, True),
    ("chatgpt", False, True, True, True, False, False, True),
    ("chatgpt", True, False, True, True, False, False, True),
    ("chatgpt", True, True, False, True, False, False, True),
    ("chatgpt", True, True, True, False, False, True, False),
    ("chatgpt", True, True, True, True, True, False, False),
])
async def test_actual_model_auth_runtime_and_model_flags_own_the_wire_gates(tmp_path, monkeypatch,
        auth_mode, apps, include_apps, include_app_usage, include_plugin_usage, mcp_disabled, app_expected, plugin_expected):
    _, _, stack, _, source, manager = await runtime_owner(tmp_path, monkeypatch)
    with RateEndpoint() as server:
        builder, context, adapter, runtime = prompt_owner(tmp_path, server, manager, stack,
            auth_mode=auth_mode, apps=apps, include_apps=include_apps,
            include_app_usage=include_app_usage, include_plugin_usage=include_plugin_usage)
        context.run_context.mcp_servers_disabled = mcp_disabled
        try:
            state = AgentState(user_message="source gates", workspace_root=tmp_path)
            messages = await builder.build(state.user_message, state)
            _ = [event async for event in adapter.stream_chat(messages)]
            [wire] = server.requests
            assert bool(tagged(wire["input"], "apps.instructions")) is app_expected
            assert bool(tagged(wire["input"], "plugins.usage_instructions")) is plugin_expected
        finally:
            await adapter.aclose()
            runtime.retire()
            await manager.stop_all()
            await source.stop_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("capabilities,disabled_skills,enabled,expected", [
    ("empty", False, True, False), ("hooks", False, True, False),
    ("skills", False, True, True), ("skills", True, True, False),
    ("tools", False, True, True), ("all", False, False, False),
])
async def test_capability_snapshot_uses_enabled_skill_rules_and_excludes_hook_only_plugins(tmp_path, monkeypatch,
        capabilities, disabled_skills, enabled, expected):
    _, _, _, _, stack, skills, source = fixture_catalog(tmp_path, monkeypatch,
        capabilities=capabilities, disabled_skills=disabled_skills, enabled=enabled)
    source.load_config(config_stack=stack, plugin_snapshot=skills._loader._plugin_snapshot)
    prepared = await prepare_environment_capabilities(turn_environments=None, host_skill_manager=skills,
        host_mcp_manager=source, feature_flags=source._feature_flags, thread_id="owner", turn_id="source-turn",
        session_source="desktop", isolated=True, environment_manager=None, local_cwd=tmp_path.as_uri())
    assert prepared.plugins_available is source.plugins_available() is expected
    if capabilities == "skills" and enabled:
        assert bool(source.plugin_instruction_capabilities("docs@local")) is expected
    await source.stop_all()


@pytest.mark.asyncio
async def test_same_manifest_bytes_drive_skill_roots_mcp_and_receiving_prompt_owner(tmp_path, monkeypatch):
    root, manifest, original, _, stack, _, source = fixture_catalog(tmp_path, monkeypatch)
    first = deepcopy(original)
    first["mcpServers"]["lookup"]["auto_start"] = False
    manifest.write_text(json.dumps(first))
    changed = {**first, "skills": "./changed", "interface": {"displayName": "Wrong revision"},
        "mcpServers": {"wrong": {"command": "wrong", "auto_start": False}}}
    path_read = Path.read_text
    reads = []
    def replace_after_read(path, *args, **kwargs):
        text = path_read(path, *args, **kwargs)
        if path.absolute() == manifest.absolute():
            reads.append(text)
            if len(reads) == 1:
                manifest.write_text(json.dumps(changed))
        return text
    monkeypatch.setattr(Path, "read_text", replace_after_read)
    loader = SkillLoader(tmp_path)
    loader._config_stack = stack
    skills = SkillManager(loader)
    skills.discover()
    assert len(reads) == 1 and {m.name for m in skills._loader._catalog} == {"docs:workflow"}
    assert {m.plugin_id for m in skills._loader._catalog} == {"docs@local"}
    snapshot = TurnEnvironmentSnapshot()
    prepared = await prepare_environment_capabilities(turn_environments=snapshot, host_skill_manager=skills,
        host_mcp_manager=source, feature_flags=source._feature_flags, thread_id="owner", turn_id="source-turn",
        session_source="desktop", isolated=True, environment_manager=None, local_cwd=tmp_path.as_uri())
    try:
        assert len(reads) == 1
        receiver = prepared.mcp_manager
        assert receiver._last_config_stack.fingerprint == stack.fingerprint
        assert prepared.skill_manager._loader._discovery_config_stack.fingerprint == stack.fingerprint
        assert [config.name for config in receiver._runtime_configs] == ["plugin:docs@local:lookup"]
        assert receiver._plugin_capability_summaries["docs@local"]["display_name"] == "Official Docs"
        assert receiver._plugin_capability_summaries["docs@local"]["has_skills"] is True
        assert prepared.plugins_available is True
        assert "capability_manifests" not in json.dumps(loader._plugin_snapshot.to_dict())
        assert path_read(root / "skills/workflow/SKILL.md").endswith("Original workflow bytes.\n")
    finally:
        await prepared.aclose()
        await snapshot.aclose()
        await source.stop_all()


def test_same_manifest_namespace_across_marketplaces_keeps_identity_and_exact_path_selection(tmp_path, monkeypatch):
    from backend.commands import plugins as commands
    from backend.services import plugin_settings_service as service

    installed = tmp_path / "plugins"
    paths = {}
    for market in ("alpha", "beta"):
        root = installed / f"docs@{market}"
        manifest = root / ".codex-plugin/plugin.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text(json.dumps({"name": "docs", "version": "1.0.0", "skills": "./skills"}))
        paths[market] = root / "skills/workflow/SKILL.md"
        paths[market].parent.mkdir(parents=True)
        paths[market].write_text(f"---\nname: workflow\ndescription: Workflow from {market}.\n---\n{market} body\n")
    config = {"feature_flags": {"plugins": True, "plugin_skills": True},
        "plugins": {"docs@alpha": {"enabled": True}, "docs@beta": {"enabled": True}}}
    monkeypatch.setenv("MINICODE_PLUGINS_DIR", str(installed))
    monkeypatch.setattr(commands, "default_plugin_roots", lambda: [installed])
    monkeypatch.setattr(service, "_load_settings_json", lambda: deepcopy(config))
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda loader: loader._plugin_search_dirs(loader._config_stack))
    def discover():
        loader = SkillLoader(tmp_path)
        loader._config_stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), deepcopy(config)),))
        manager = SkillManager(loader)
        manager.discover(discovery_cache=cache)
        return manager
    cache = SkillDiscoveryCache()
    admitted = discover()
    assert [meta.name for meta in admitted.list_metas()] == ["docs:workflow", "docs:workflow"]
    assert {meta.plugin_id for meta in admitted.list_metas()} == {"docs@alpha", "docs@beta"}
    assert admitted._loader.get_unambiguous_meta("docs:workflow") is None
    assert admitted.load_skill_payload("docs:workflow") is None
    assert admitted._loader.get_metas("docs@alpha:workflow") == []
    for market, path in paths.items():
        assert admitted.get_meta_by_path(path).plugin_id == f"docs@{market}"
        assert admitted.load_skill_payload("docs:workflow", path)["content"] == path.read_text()
    assert {(item["name"], item["plugin_id"]) for item in admitted.list_all()} == {
        ("docs:workflow", "docs@alpha"), ("docs:workflow", "docs@beta")}
    config["plugins"]["docs@beta"]["enabled"] = False
    current = discover()
    assert [(meta.name, meta.plugin_id) for meta in current.list_metas()] == [("docs:workflow", "docs@alpha")]
    assert current.load_skill_payload("docs:workflow")["content"] == paths["alpha"].read_text()
    assert current.load_skill_payload("docs:workflow", paths["beta"]) is None
    assert current.read_skill_detail(paths["beta"])["plugin_id"] == "docs@beta"
    assert current.read_skill_detail(paths["beta"])["plugin_enabled"] is False
    assert len(admitted.list_metas()) == 2


def test_captured_plugin_identity_does_not_supply_the_manifest_namespace(tmp_path, monkeypatch):
    from backend.plugins.manager import PluginManager, PluginSnapshot

    _, _, _, _, stack, original, source = fixture_catalog(tmp_path, monkeypatch, capabilities="skills")
    inventory = deepcopy(original._loader._plugin_snapshot.payload)
    inventory["plugins"][0]["name"] = "manifest-namespace"
    # Native PluginSkillRoot carries these two fields independently. This
    # checks that captured DTO contract without claiming an install alias.
    monkeypatch.setattr(PluginManager, "snapshot", lambda _manager: PluginSnapshot(inventory))
    loader = SkillLoader(tmp_path)
    loader._config_stack = stack
    current = SkillManager(loader)
    current.discover()
    [meta] = current.list_metas()
    assert meta.name == "manifest-namespace:workflow" and meta.plugin_id == "docs@local"
    assert current.load_skill_payload("manifest-namespace:workflow") is not None
    assert current.load_skill_payload("docs@local:workflow") is None
    source.load_config(config_stack=stack, plugin_snapshot=loader._plugin_snapshot)
    source.capture_plugin_runtime(source, current, config_stack=stack)
    summary = source.plugin_instruction_capabilities("docs@local")
    assert summary["plugin_namespace"] == "manifest-namespace" and summary["has_skills"] is True
