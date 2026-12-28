"""Batch 10 regression tests: McpBoards per-thread runtime wiring and dynamic DATA_ROOT/STATE_ROOT seams."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from backend import config as backend_config
from backend.agent.environment_runtime import (
    bind_message_board_mcp_for_turn,
    stop_message_board_mcp_for_turn,
)
from backend.agent.loop_bootstrap import (
    cleanup_failed_bootstrap,
)
from backend.agent.message_board_mcp import (
    MCP_CONTRIBUTOR_ID,
    MCP_SERVER_NAME,
)
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.config import load_config
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import FeatureFlags
from backend.llm.base import LLMAdapter
from backend.mcp.environment_runtime import prepare_environment_capabilities
from backend.mcp.manager import MCPServerManager
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services import (
    doctor_service,
    local_environment_settings,
    storage_settings_service,
)
from backend.skills.manager import SkillManager


class _NoopLLM(LLMAdapter):
    def __init__(self) -> None:
        self.model = "mock-model"
        self.provider = "mock"
        self.model_messages = None

    async def complete(self, *args: Any, **kwargs: Any) -> Any:
        return None

    async def stream(self, *args: Any, **kwargs: Any):
        if False:
            yield None

    async def simple_chat(self, *args: Any, **kwargs: Any) -> Any:
        return ""

    async def stream_chat(self, *args: Any, **kwargs: Any):
        if False:
            yield None


def _make_runtime_and_context(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    feature_flags: dict[str, bool],
    runtime_configs: tuple[Any, ...] | None = None,
    in_memory_board: bool = True,
):
    data_root = tmp_path / "data"
    state_root = tmp_path / "state"
    data_root.mkdir(parents=True, exist_ok=True)
    state_root.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(backend_config, "DATA_ROOT", data_root)
    monkeypatch.setattr(backend_config, "STATE_ROOT", state_root)

    config_path = tmp_path / ".mcp.json"
    config_path.write_text("{}", encoding="utf-8")

    # Build a real isolated ConfigLayerStack with v2 + message board options.
    features_cfg: dict[str, Any] = dict(feature_flags)
    if feature_flags.get("multi_agent_v2") and in_memory_board:
        features_cfg["multi_agent_v2"] = {"enabled": True, "message_board_in_memory": True}
    stack = ConfigLayerStack(
        layers=(
            ConfigLayer(
                source=ConfigLayerSource(kind="user", file=str(state_root / "config.toml")),
                config={"features": features_cfg},
            ),
        ),
    )
    app_cfg = load_config(cwd=tmp_path)
    merged_flags = FeatureFlags({**app_cfg.feature_flags.flags, **feature_flags})
    app_cfg = replace(
        app_cfg,
        feature_flags=merged_flags,
        config_layer_stack=stack,
    )
    llm = _NoopLLM()
    snapshot = ModelExecutionSnapshot.capture(app_cfg, llm)

    runtime = AgentRuntime(
        metrics_file=state_root / "metrics.jsonl",
        swarm_store_dir=state_root / "swarm",
        enable_lease_heartbeat=False,
    )
    conv_id = "conv-b10"
    record = runtime.start_run(
        conversation_id=conv_id,
        role="main",
    )
    runtime.configure_subagent_limit(conv_id, 4, source_v2=True)
    manager = MCPServerManager(
        config_path=config_path,
        workspace_root=tmp_path,
        feature_flags=merged_flags,
        runtime_configs=runtime_configs,
    )
    run_context = RunContext(
        agent_runtime=runtime,
        mcp_manager=manager,
        model_execution=snapshot,
        multi_agent_version="v2",
    )
    tool_context = ToolExecutionContext(
        permission=PermissionContext(mode="confirm"),
        session_id="sess-b10",
        task_id=record.run_id,
        conversation_id=conv_id,
        turn_id=record.run_id,
        workspace_root=tmp_path,
        run_context=run_context,
        metadata={
            "agent_id": record.run_id,
            "run_id": record.run_id,
            "turn_id": record.run_id,
            "conversation_id": conv_id,
        },
    )
    return runtime, manager, run_context, tool_context, record, snapshot, llm


def test_prepare_environment_capabilities_message_board_default_off_and_on(tmp_path: Path) -> None:
    config_path = tmp_path / ".mcp.json"
    config_path.write_text("{}", encoding="utf-8")

    async def run() -> None:
        # 1. Flag OFF (default): no bind, no server, no contributor.
        mgr_off = MCPServerManager(config_path=config_path, workspace_root=tmp_path)
        prepared_off = await prepare_environment_capabilities(
            turn_environments=None,
            host_skill_manager=SkillManager(),
            host_mcp_manager=mgr_off,
            feature_flags=FeatureFlags({}),
            thread_id="t-off",
            turn_id="turn-off",
            session_source="desktop",
            isolated=False,
            environment_manager=None,
            local_cwd=tmp_path.as_uri(),
            message_board_tree_id="tree-off",
            message_board_caller_id="caller-off",
            message_board_handler=lambda *_: {"ok": True},
        )
        assert prepared_off.message_board_caller_id == ""
        assert mgr_off.message_board_mcp is None
        await prepared_off.aclose()

        # 2. Flag ON with turn_environments=None: binds on host manager, consumes refresh, closes on aclose().
        mgr_on = MCPServerManager(
            config_path=config_path,
            workspace_root=tmp_path,
            feature_flags=FeatureFlags({"agent_message_board_mcp": True}),
        )
        prepared_on = await prepare_environment_capabilities(
            turn_environments=None,
            host_skill_manager=SkillManager(),
            host_mcp_manager=mgr_on,
            feature_flags=FeatureFlags({"agent_message_board_mcp": True}),
            thread_id="t-on",
            turn_id="turn-on",
            session_source="desktop",
            isolated=False,
            environment_manager=None,
            local_cwd=tmp_path.as_uri(),
            message_board_tree_id="tree-on",
            message_board_caller_id="caller-on",
            message_board_handler=lambda *_: {"ok": True},
        )
        assert prepared_on.message_board_caller_id == "caller-on"
        registry = mgr_on.message_board_mcp
        assert registry is not None and registry.active_server_count == 1
        assert registry.is_bound("caller-on") is True
        # Refresh signal was already consumed once during prepare.
        assert mgr_on.consume_message_board_mcp_refresh("caller-on") is False
        # aclose() unbinds and shuts down owned loopback server cleanly, and is idempotent.
        await prepared_on.aclose()
        assert prepared_on.message_board_caller_id == ""
        assert mgr_on.message_board_mcp is None
        assert registry.active_server_count == 0
        await prepared_on.aclose()

    asyncio.run(run())


def test_bind_message_board_mcp_for_turn_default_off_and_real_roundtrip(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def run() -> None:
        # 1. Default OFF: no-op, no socket, no environment_capabilities created.
        runtime_off, mgr_off, rc_off, tc_off, _rec_off, _snap_off, _llm_off = _make_runtime_and_context(
            tmp_path / "off",
            monkeypatch,
            feature_flags={
                "multi_agent_v2": True,
                "agent_message_board": True,
            },
        )
        try:
            assert await bind_message_board_mcp_for_turn(tc_off) == ""
            assert mgr_off.message_board_mcp is None
            assert rc_off.environment_capabilities is None
        finally:
            await runtime_off.aclose(release_lease=True)

        # 2. Flag ON: binds, merges _runtime_configs, serves real board JSON-RPC, cleans up on close_environment_snapshots().
        runtime, mgr, rc, tc, record, _snap, _llm = _make_runtime_and_context(
            tmp_path / "on",
            monkeypatch,
            feature_flags={
                "multi_agent_v2": True,
                "agent_message_board": True,
                "agent_message_board_mcp": True,
            },
            runtime_configs=(),
        )
        try:
            caller_id = await bind_message_board_mcp_for_turn(tc)
            assert caller_id == record.run_id
            registry = mgr.message_board_mcp
            assert registry is not None and registry.active_server_count == 1
            assert registry.is_bound(caller_id) is True
            # Refresh was consumed once during bind.
            assert mgr.consume_message_board_mcp_refresh(caller_id) is False
            # _runtime_configs now includes codex_message_board contributor entry.
            cfgs = {c.name: c for c in mgr.load_config()}
            assert MCP_SERVER_NAME in cfgs
            cfg = cfgs[MCP_SERVER_NAME]
            assert cfg.source == MCP_CONTRIBUTOR_ID
            assert rc.environment_capabilities is not None
            assert rc.environment_capabilities.message_board_caller_id == caller_id

            # Real loopback JSON-RPC round-trip: create_channel -> get_channels.
            headers = {
                "Authorization": cfg.headers["Authorization"],
                "X-Codex-Caller-Id": caller_id,
            }
            async with httpx.AsyncClient(timeout=5.0) as client:
                r1 = await client.post(
                    cfg.url,
                    headers=headers,
                    json={
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "tools/call",
                        "params": {
                            "name": "create_channel",
                            "arguments": {"channel_name": "dev-sync", "description": "batch 10"},
                        },
                    },
                )
                assert r1.status_code == 200
                res1 = r1.json()["result"]
                assert res1["isError"] is False
                assert res1["structuredContent"]["channel_name"] == "dev-sync"

                r2 = await client.post(
                    cfg.url,
                    headers=headers,
                    json={
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/call",
                        "params": {"name": "get_channels", "arguments": {}},
                    },
                )
                assert r2.status_code == 200
                res2 = r2.json()["result"]
                assert res2["isError"] is False
                names = [ch["channel_name"] for ch in res2["structuredContent"]["results"]]
                assert "dev-sync" in names

            # Turn completion teardown via close_environment_snapshots().
            await rc.close_environment_snapshots()
            assert rc.environment_capabilities is None
            assert mgr.message_board_mcp is None
            assert registry.active_server_count == 0
            assert registry.bound_caller_ids == ()
        finally:
            await mgr.stop_all()
            await runtime.aclose(release_lease=True)

    asyncio.run(run())


def test_bind_message_board_mcp_for_turn_rollback_and_failed_bootstrap_cleanup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def run() -> None:
        # 1. Error during post-bind refresh rolls back cleanly.
        runtime, mgr, rc, tc, _record, _snap, _llm = _make_runtime_and_context(
            tmp_path / "err",
            monkeypatch,
            feature_flags={
                "multi_agent_v2": True,
                "agent_message_board": True,
                "agent_message_board_mcp": True,
            },
        )
        try:
            def boom_refresh(_caller: str) -> bool:
                raise RuntimeError("refresh failed")

            monkeypatch.setattr(mgr, "consume_message_board_mcp_refresh", boom_refresh)
            with pytest.raises(RuntimeError, match="refresh failed"):
                await bind_message_board_mcp_for_turn(tc)
            assert mgr.message_board_mcp is None
            assert rc.environment_capabilities is None
        finally:
            await mgr.stop_all()
            await runtime.aclose(release_lease=True)

        # 2. cleanup_failed_bootstrap unbinds and shuts down server.
        runtime2, mgr2, rc2, tc2, record2, _snap2, _llm2 = _make_runtime_and_context(
            tmp_path / "fail-boot",
            monkeypatch,
            feature_flags={
                "multi_agent_v2": True,
                "agent_message_board": True,
                "agent_message_board_mcp": True,
            },
        )
        try:
            caller_id = await bind_message_board_mcp_for_turn(tc2)
            assert caller_id == record2.run_id
            registry2 = mgr2.message_board_mcp
            assert registry2 is not None and registry2.active_server_count == 1
            await cleanup_failed_bootstrap(None, AgentState(user_message="hi"), rc2)
            assert mgr2.message_board_mcp is None
            assert registry2.active_server_count == 0
            assert rc2.environment_capabilities.message_board_caller_id == ""
        finally:
            await mgr2.stop_all()
            await runtime2.aclose(release_lease=True)

        # 3. stop_message_board_mcp_for_turn completes teardown even if cancelled mid-flight.
        runtime3, mgr3, rc3, tc3, _record3, _snap3, _llm3 = _make_runtime_and_context(
            tmp_path / "cancel",
            monkeypatch,
            feature_flags={
                "multi_agent_v2": True,
                "agent_message_board": True,
                "agent_message_board_mcp": True,
            },
        )
        try:
            caller_id = await bind_message_board_mcp_for_turn(tc3)
            registry3 = mgr3.message_board_mcp
            assert registry3 is not None and registry3.active_server_count == 1
            entered = asyncio.Event()
            release = asyncio.Event()
            orig_stop = mgr3.stop_message_board_thread

            async def delayed_stop(cid: str) -> bool:
                entered.set()
                await release.wait()
                return await orig_stop(cid)

            monkeypatch.setattr(mgr3, "stop_message_board_thread", delayed_stop)
            stop_task = asyncio.create_task(stop_message_board_mcp_for_turn(mgr3, caller_id))
            await asyncio.wait_for(entered.wait(), timeout=2.0)
            stop_task.cancel()
            release.set()
            assert await stop_task is True
            assert mgr3.message_board_mcp is None
            assert registry3.active_server_count == 0
        finally:
            await mgr3.stop_all()
            await runtime3.aclose(release_lease=True)

    asyncio.run(run())


def test_local_environment_settings_dynamic_data_root_and_compat_seams(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert local_environment_settings.DATA_ROOT is None
    # Root conftest.py isolates SELECTIONS_FILE and SHELL_ENVIRONMENTS_FILE via the compat
    # seams during pytest; reset them to None to verify dynamic backend.config.DATA_ROOT resolution.
    monkeypatch.setattr(local_environment_settings, "SELECTIONS_FILE", None)
    monkeypatch.setattr(local_environment_settings, "SHELL_ENVIRONMENTS_FILE", None)

    ws = tmp_path / "ws"
    env_dir = ws / ".minicode" / "environments"
    env_dir.mkdir(parents=True)
    env_file = env_dir / "environment.toml"
    env_file.write_text('version = 1\nname = "Dev"\n\n[setup]\nscript = "echo hi"\n', encoding="utf-8")

    root_a = tmp_path / "data-a"
    root_b = tmp_path / "data-b"
    monkeypatch.setattr(backend_config, "DATA_ROOT", root_a)
    local_environment_settings.select_environment(ws, str(env_file))
    local_environment_settings.store_worktree_shell_environment(ws, {"set": {"FOO": "a"}, "exclude": []})
    assert (root_a / "local-environment-selections.json").is_file()
    assert (root_a / "local-environment-shell.json").is_file()
    assert local_environment_settings.read_worktree_shell_environment(ws) == {"set": {"FOO": "a"}, "exclude": []}

    # Switching backend.config.DATA_ROOT redirects reads/writes dynamically without reimport.
    monkeypatch.setattr(backend_config, "DATA_ROOT", root_b)
    assert not (root_b / "local-environment-selections.json").exists()
    assert local_environment_settings.read_worktree_shell_environment(ws) is None
    local_environment_settings.store_worktree_shell_environment(ws, {"set": {"FOO": "b"}, "exclude": []})
    assert (root_b / "local-environment-shell.json").is_file()
    assert local_environment_settings.read_worktree_shell_environment(ws) == {"set": {"FOO": "b"}, "exclude": []}

    # Module-level DATA_ROOT compat seam overrides backend.config.DATA_ROOT.
    root_c = tmp_path / "data-c"
    monkeypatch.setattr(local_environment_settings, "DATA_ROOT", root_c)
    local_environment_settings.store_worktree_shell_environment(ws, {"set": {"FOO": "c"}, "exclude": []})
    assert (root_c / "local-environment-shell.json").is_file()

    # Module-level SELECTIONS_FILE / SHELL_ENVIRONMENTS_FILE compat seams override DATA_ROOT.
    custom_sel = tmp_path / "custom-sel.json"
    custom_shell = tmp_path / "custom-shell.json"
    monkeypatch.setattr(local_environment_settings, "SELECTIONS_FILE", custom_sel)
    monkeypatch.setattr(local_environment_settings, "SHELL_ENVIRONMENTS_FILE", custom_shell)
    local_environment_settings.select_environment(ws, str(env_file))
    local_environment_settings.store_worktree_shell_environment(ws, {"set": {"FOO": "custom"}, "exclude": []})
    assert custom_sel.is_file()
    assert custom_shell.is_file()
    assert local_environment_settings.read_worktree_shell_environment(ws) == {"set": {"FOO": "custom"}, "exclude": []}


def test_storage_settings_service_dynamic_roots_and_compat_seams(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert storage_settings_service.DATA_ROOT is None
    assert storage_settings_service.STATE_ROOT is None

    data_a = tmp_path / "data-a"
    state_a = tmp_path / "state-a"
    data_b = tmp_path / "data-b"
    state_b = tmp_path / "state-b"
    for d in (data_a, data_b):
        (d / "conversations").mkdir(parents=True)
    for s in (state_a, state_b):
        (s / "visualizations").mkdir(parents=True)
    (data_a / "a.txt").write_bytes(b"a" * 10)
    (data_b / "b.txt").write_bytes(b"b" * 100)
    (state_a / "visualizations" / "va.html").write_bytes(b"1" * 10)
    (state_b / "visualizations" / "vb.html").write_bytes(b"2" * 200)

    monkeypatch.setattr(storage_settings_service, "storage_records", lambda: _DummyRecords())
    monkeypatch.setattr(
        "backend.services.worktree_settings_service.list_managed_worktrees",
        lambda **_kwargs: [],
    )

    # Dynamic backend.config resolution.
    monkeypatch.setattr(backend_config, "DATA_ROOT", data_a)
    monkeypatch.setattr(backend_config, "STATE_ROOT", state_a)
    monkeypatch.setattr("backend.conversations.repository.CONVERSATION_DATA_DIR", data_a / "conversations")
    assert storage_settings_service.disk_usage()["path"] == str(data_a)
    usage_a = storage_settings_service.app_disk_usage()
    assert usage_a["path"] == str(data_a)
    vis_a = next(c["bytes"] for c in usage_a["categories"] if c["name"] == "visualizations")

    monkeypatch.setattr(backend_config, "DATA_ROOT", data_b)
    monkeypatch.setattr(backend_config, "STATE_ROOT", state_b)
    monkeypatch.setattr("backend.conversations.repository.CONVERSATION_DATA_DIR", data_b / "conversations")
    assert storage_settings_service.disk_usage()["path"] == str(data_b)
    usage_b = storage_settings_service.app_disk_usage()
    assert usage_b["path"] == str(data_b)
    vis_b = next(c["bytes"] for c in usage_b["categories"] if c["name"] == "visualizations")
    assert vis_a > 0 and vis_b > 0 and vis_a != vis_b

    # Module-level compat seams override backend.config.
    monkeypatch.setattr(storage_settings_service, "DATA_ROOT", data_a)
    monkeypatch.setattr(storage_settings_service, "STATE_ROOT", state_a)
    usage_seam = storage_settings_service.app_disk_usage()
    assert usage_seam["path"] == str(data_a)
    vis_seam = next(c["bytes"] for c in usage_seam["categories"] if c["name"] == "visualizations")
    assert vis_seam == vis_a


class _DummyRecords:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def conversation_agent_ids(self, _cid: str):
        return {"run_ids": [], "subagent_ids": []}


def test_doctor_service_dynamic_roots_and_compat_seams(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert doctor_service.DATA_ROOT is None
    assert doctor_service.STATE_ROOT is None

    data_a = tmp_path / "data-a"
    state_a = tmp_path / "state-a"
    data_b = tmp_path / "data-b"
    state_b = tmp_path / "state-b"
    for p in (data_a, state_a, data_b, state_b):
        p.mkdir(parents=True)

    (data_a / ".mcp.json").write_text(json.dumps({"mcpServers": {"one": {}, "two": {}}}), encoding="utf-8")
    (data_b / ".mcp.json").write_text("{not-json", encoding="utf-8")

    monkeypatch.setattr(backend_config, "DATA_ROOT", data_a)
    monkeypatch.setattr(backend_config, "STATE_ROOT", state_a)
    rep_a = doctor_service.build_doctor_report(workspace_root=tmp_path)
    mcp_a = next(c for c in rep_a["checks"] if c["id"] == "mcp_config")
    assert mcp_a["status"] == "ok"
    assert mcp_a["details"]["serverCount"] == 2

    monkeypatch.setattr(backend_config, "DATA_ROOT", data_b)
    monkeypatch.setattr(backend_config, "STATE_ROOT", state_b)
    rep_b = doctor_service.build_doctor_report(workspace_root=tmp_path)
    mcp_b = next(c for c in rep_b["checks"] if c["id"] == "mcp_config")
    assert mcp_b["status"] == "warning"
    assert ".mcp.json" in mcp_b["details"]["invalidFiles"]

    # Module-level compat seams override backend.config.
    monkeypatch.setattr(doctor_service, "DATA_ROOT", data_a)
    monkeypatch.setattr(doctor_service, "STATE_ROOT", state_a)
    rep_seam = doctor_service.build_doctor_report(workspace_root=tmp_path)
    mcp_seam = next(c for c in rep_seam["checks"] if c["id"] == "mcp_config")
    assert mcp_seam["status"] == "ok"
    assert mcp_seam["details"]["serverCount"] == 2
