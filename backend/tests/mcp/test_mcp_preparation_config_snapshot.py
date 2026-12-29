from __future__ import annotations

from copy import deepcopy
from unittest.mock import AsyncMock, Mock

import pytest

from backend.agent.environment_selection import TurnEnvironmentSnapshot
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import FeatureFlags
from backend.mcp.environment_runtime import prepare_environment_capabilities
from backend.mcp.manager import MCPServerConfig, MCPServerManager


@pytest.mark.asyncio
async def test_environment_preparation_captures_host_layers_once_and_refreshes_them_next_step(tmp_path, monkeypatch):
    flags = FeatureFlags({"plugins": False, "executor_capability_discovery": False})
    source = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path,
        managed_settings_dir=tmp_path / "managed", requirements_path=tmp_path / "requirements.toml", feature_flags=flags)
    allowed = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(tmp_path / "config.toml")), {}),))
    denied = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(tmp_path / "config.toml")),
        {"denied_mcp_servers": [{"name": "controlled"}]}),))
    load_stack = Mock(side_effect=[allowed, denied])
    monkeypatch.setattr("backend.config.load_config_layer_stack", load_stack)
    plugins = Mock(return_value=[])
    monkeypatch.setattr(source, "_load_plugin_configs", plugins)
    monkeypatch.setattr(source, "_load_enterprise_configs", lambda: (False, []))
    config = MCPServerConfig("controlled", command="unused-test-transport", source="user", auto_start=False)
    monkeypatch.setattr(source, "_load_local_configs", lambda: [deepcopy(config)])
    monkeypatch.setattr(source, "_load_project_configs", lambda: [])
    # Exercise real preparation/catalog/policy owners without launching a peer.
    monkeypatch.setattr(MCPServerManager, "start_all", AsyncMock())
    snapshot = TurnEnvironmentSnapshot()
    prepared = []
    try:
        for index in range(2):
            current = await prepare_environment_capabilities(turn_environments=snapshot, host_skill_manager=None,
                host_mcp_manager=source, feature_flags=flags, thread_id="owner", turn_id=f"turn-{index}",
                session_source="desktop", isolated=True, environment_manager=None, local_cwd=tmp_path.as_uri(),
                previous=prepared[-1] if prepared else None)
            prepared.append(current)
            assert load_stack.call_count == index + 1
        assert [call.kwargs["config_stack"] for call in plugins.call_args_list] == [allowed, denied]
        assert [call.kwargs["plugin_snapshot"] for call in plugins.call_args_list] == [
            item.skill_manager._loader._plugin_snapshot for item in prepared]
        assert prepared[0].mcp_manager._runtime_configs[0].enabled is True
        assert prepared[1].mcp_manager._runtime_configs[0].enabled is False
        assert prepared[1].mcp_manager._runtime_configs[0].disabled_reason == "Blocked by MiniCode MCP policy"
        for call in load_stack.call_args_list:
            assert call.kwargs == {"cwd": tmp_path, "requirements_path": source._requirements_path,
                "managed_settings_dir": source._managed_settings_dir}
    finally:
        for item in prepared:
            await item.aclose()
        await snapshot.aclose()
        await source.stop_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("finish", ["success", "cancel", "shutdown", "failure", "turn"])
async def test_workspace_reload_prepares_a_fresh_inventory_off_loop_before_publication(tmp_path, monkeypatch, finish):
    import asyncio
    import threading

    from backend.plugins.manager import PluginManager, PluginSnapshot

    manager = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path,
        managed_settings_dir=tmp_path / "managed", requirements_path=tmp_path / "requirements.toml")
    source = ConfigLayerSource("user", file=str(tmp_path / "config.toml"))
    allowed = ConfigLayerStack((ConfigLayer(source, {}),))
    denied = ConfigLayerStack((ConfigLayer(source, {"denied_mcp_servers": [{"name": "controlled"}]}),))
    second = allowed if finish == "turn" else denied
    monkeypatch.setattr("backend.config.load_config_layer_stack", Mock(side_effect=[allowed, second, denied]))
    monkeypatch.setattr(manager, "_load_enterprise_configs", lambda: (False, []))
    monkeypatch.setattr(manager, "_load_project_configs", lambda: [])
    monkeypatch.setattr(manager, "_load_local_configs", lambda: [
        MCPServerConfig("controlled", command="unused-test-transport", source="user", auto_start=False)])
    loop = asyncio.get_running_loop()
    main_thread = threading.get_ident()
    entered, release = asyncio.Event(), threading.Event()
    reads = []

    def capture(plugins):
        reads.append((threading.get_ident(), plugins.config_stack))
        if len(reads) == 2:
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(5)
            if finish == "failure":
                raise OSError("inventory unavailable")
        return PluginSnapshot({"fingerprint": str(len(reads)), "plugins": []})

    monkeypatch.setattr(PluginManager, "snapshot", capture)
    task = None
    try:
        await manager.start_all()
        assert len(reads) == 1 and reads[0][0] != main_thread and reads[0][1] is allowed
        assert manager.get_server_config("controlled").enabled
        assert manager._plugin_snapshot.fingerprint == "1"
        task = asyncio.create_task(manager.reload_config())
        await asyncio.wait_for(entered.wait(), 2)
        assert len(reads) == 2 and reads[1][0] != main_thread and reads[1][1] is second
        assert manager._plugin_snapshot.fingerprint == "1"
        if finish == "cancel":
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done() and manager._reload_lock.locked()
        elif finish == "shutdown":
            manager.begin_shutdown()
        elif finish == "turn":
            # A turn can capture a newer host catalog without awaiting the reload lock.
            current = manager.load_config(config_stack=denied, plugin_snapshot=PluginSnapshot({"fingerprint": "turn"}))
            assert not current[0].enabled
            assert manager._plugin_snapshot.fingerprint == "turn"
        release.set()
        if finish in {"success", "turn"}:
            await task
            assert manager._plugin_snapshot.fingerprint == ("3" if finish == "turn" else "2")
            assert not manager.get_server_config("controlled").enabled
            assert manager.get_server_config("controlled").disabled_reason == "Blocked by MiniCode MCP policy"
        else:
            with pytest.raises(asyncio.CancelledError if finish == "cancel" else RuntimeError):
                await task
            assert manager._plugin_snapshot.fingerprint == "1"
            assert manager.get_server_config("controlled").enabled
    finally:
        release.set()
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)
        await manager.stop_all()
