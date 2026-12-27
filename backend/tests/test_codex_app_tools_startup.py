from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest

from backend.mcp.codex_app_tools import apply_codex_app_runtime_policy
from backend.mcp.manager import MCPServerConfig, MCPServerManager, ServerStatus
from backend.plugins.bundled_policy import sync_bundled_plugins_when_missing
from backend.services.codex_app_tools_service import REMOTE_ALLOWED_TOOL_NAMES


def _resolve_node_like_runtime() -> tuple[str, bool]:
    """Return (executable_path, is_electron) using real local Electron if present, else node."""
    repo_root = Path(__file__).resolve().parents[2]
    electron_candidates = [
        repo_root / "desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
        repo_root / "desktop/node_modules/electron/dist/electron",
    ]
    for candidate in electron_candidates:
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate), True
    node_bin = shutil.which("node")
    if node_bin:
        return node_bin, False
    pytest.skip("Neither Electron nor Node.js runtime is available")


def test_apply_codex_app_runtime_policy_matches_plugin_server_name_and_isolates():
    cfg = MCPServerConfig(
        name="plugin:codex-app-tools@minicode-bundled:codex_app",
        transport="stdio",
        command="node",
        args=["./server.mjs"],
        env={"PATH": "/usr/bin:/bin"},
        plugin_id="codex-app-tools@minicode-bundled",
        plugin_server_name="codex_app",
    )
    env = {
        "PATH": "/usr/bin:/bin",
        "MINICODE_APP_TOOLS_PIPE": "/Volumes/D/pipe.sock",
        "MINICODE_APP_TOOLS_TOKEN": "tok-abc",
        "MINICODE_API_BASE_URL": "http://127.0.0.1:9999",
    }

    ephemeral_cfg = apply_codex_app_runtime_policy(cfg, ephemeral=True, is_remote=False, env=env)
    assert ephemeral_cfg.env["MINICODE_APP_TOOLS_PIPE"] == "/Volumes/D/pipe.sock"
    assert ephemeral_cfg.env["MINICODE_APP_TOOLS_TOKEN"] == "tok-abc"
    assert ephemeral_cfg.env["MINICODE_API_BASE_URL"] == "http://127.0.0.1:9999"
    assert ephemeral_cfg.env["MINICODE_APP_TOOLS_EPHEMERAL"] == "1"
    assert ephemeral_cfg.enabled_tools == []

    remote_cfg = apply_codex_app_runtime_policy(cfg, ephemeral=False, is_remote=True, env=env)
    assert remote_cfg.env["MINICODE_APP_TOOLS_REMOTE"] == "1"
    assert set(remote_cfg.enabled_tools or ()) == set(REMOTE_ALLOWED_TOOL_NAMES)
    assert remote_cfg.default_tools_approval_mode == "prompt"

    # Unrelated plugin servers must remain untouched.
    other_cfg = MCPServerConfig(
        name="plugin:other@minicode-bundled:other_srv",
        transport="stdio",
        command="node",
        args=["./index.js"],
        env={"PATH": "/usr/bin:/bin"},
        plugin_id="other@minicode-bundled",
        plugin_server_name="other_srv",
    )
    assert apply_codex_app_runtime_policy(other_cfg, ephemeral=True, env=env) is other_cfg


def test_apply_codex_app_runtime_policy_falls_back_to_editor_node_on_minimal_path(tmp_path):
    fake_electron = tmp_path / "Electron"
    fake_electron.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_electron.chmod(0o755)
    cfg = MCPServerConfig(
        name="plugin:codex-app-tools@minicode-bundled:codex_app",
        transport="stdio",
        command="node",
        args=["./server.mjs"],
        env={"PATH": "/usr/bin:/bin"},
        plugin_id="codex-app-tools@minicode-bundled",
        plugin_server_name="codex_app",
    )
    patched = apply_codex_app_runtime_policy(
        cfg,
        env={"PATH": "/usr/bin:/bin", "MINICODE_EDITOR_NODE": str(fake_electron)},
    )
    assert patched.command == str(fake_electron)
    assert patched.env["ELECTRON_RUN_AS_NODE"] == "1"


def test_codex_app_plugin_connects_under_minimal_path_with_editor_node(tmp_path, monkeypatch):
    runtime_bin, _is_electron = _resolve_node_like_runtime()
    state_root = tmp_path / "state"
    state_root.mkdir(parents=True)
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state_root))
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setenv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
    monkeypatch.setenv("MINICODE_EDITOR_NODE", runtime_bin)
    monkeypatch.setenv("MINICODE_APP_TOOLS_PIPE", str(tmp_path / "app.sock"))
    monkeypatch.setenv("MINICODE_APP_TOOLS_TOKEN", "test-pipe-token")
    monkeypatch.setenv("MINICODE_API_BASE_URL", "http://127.0.0.1:9999")

    repo_root = Path(__file__).resolve().parents[2]

    async def run() -> None:
        sync_result = await sync_bundled_plugins_when_missing()
        assert "codex-app-tools@minicode-bundled" in sync_result["installed"]

        manager = MCPServerManager(workspace_root=repo_root)
        configs = manager._load_plugin_configs()
        target_name = "plugin:codex-app-tools@minicode-bundled:codex_app"
        codex_cfg = next((c for c in configs if c.name == target_name), None)
        assert codex_cfg is not None
        assert codex_cfg.command == runtime_bin
        assert codex_cfg.env.get("ELECTRON_RUN_AS_NODE") == "1"

        await manager.start_server(codex_cfg)
        try:
            state = manager._servers[target_name]
            assert state.status == ServerStatus.CONNECTED, f"Expected CONNECTED, got {state.status}: {state.last_error}"
            assert not state.last_error
            tool_names = {tool.name for tool in state.tools}
            assert {"list_threads", "create_thread", "read_thread_terminal"}.issubset(tool_names)
            assert len(tool_names) >= 50
        finally:
            await manager.stop_all()

    asyncio.run(run())


def test_codex_app_server_mjs_runs_from_path_with_spaces(tmp_path):
    node_bin = shutil.which("node")
    if not node_bin:
        pytest.skip("Node.js runtime is required")
    repo_root = Path(__file__).resolve().parents[2]
    spaced_dir = tmp_path / "MiniCode Desktop App"
    spaced_dir.mkdir(parents=True)
    server_copy = spaced_dir / "server.mjs"
    shutil.copy2(repo_root / "backend/plugins/bundled/codex-app-tools/server.mjs", server_copy)

    payload = (
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}) + "\n"
        + json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}) + "\n"
    )
    proc = subprocess.run(
        [node_bin, "./server.mjs"],
        input=payload,
        capture_output=True,
        text=True,
        cwd=str(spaced_dir),
        timeout=15,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    lines = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    assert len(lines) == 2
    assert lines[0]["result"]["serverInfo"]["name"] == "codex_app"
    assert len(lines[1]["result"]["tools"]) >= 50
