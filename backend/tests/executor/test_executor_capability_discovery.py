from __future__ import annotations

import json
import os
from types import SimpleNamespace

import pytest

from backend.hooks.environment import with_executor_plugin_hooks
from backend.hooks.manager import HookManager
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.plugins.bundled_hooks import is_allowlisted_bundled_cleanup_hook
from backend.plugins.executor_hooks import executor_plugin_hook_sources, executor_plugin_hook_sources_v2
from backend.workspace.executor_local import LocalExecutionEnvironmentBackend


def test_w11crt02_executor_inline_mcp_cleanup_hook_admission_and_routing():
    handler = {"type": "mcp_tool", "server": "node_repl", "tool": "turn_ended"}
    assert (
        is_allowlisted_bundled_cleanup_hook(
            plugin_id="computer-use@openai-bundled",
            event="Stop",
            matcher=None,
            handler=handler,
        )
        is True
    )
    assert (
        is_allowlisted_bundled_cleanup_hook(
            plugin_id="unified-computer-use@openai-bundled",
            event="Stop",
            matcher=None,
            handler={"type": "mcp_tool", "server": "cua_repl", "tool": "turn_ended"},
        )
        is True
    )
    assert (
        is_allowlisted_bundled_cleanup_hook(
            plugin_id="untrusted@third-party",
            event="Stop",
            matcher=None,
            handler=handler,
        )
        is False
    )
    for event_name in ("Stop", "Interrupt", "SubagentStop"):
        assert (
            is_allowlisted_bundled_cleanup_hook(
                plugin_id="browser@minicode-bundled",
                event=event_name,
                matcher=None,
                handler=handler,
            )
            is True
        )
    assert (
        is_allowlisted_bundled_cleanup_hook(
            plugin_id="unified-computer-use@minicode-bundled",
            event="Stop",
            matcher=None,
            handler={"type": "mcp_tool", "server": "cua_repl", "tool": "turn_ended"},
        )
        is True
    )
    assert (
        is_allowlisted_bundled_cleanup_hook(
            plugin_id="browser@minicode-bundled",
            event="PreToolUse",
            matcher=None,
            handler=handler,
        )
        is False
    )
    assert (
        is_allowlisted_bundled_cleanup_hook(
            plugin_id="browser@minicode-bundled",
            event="Stop",
            matcher=None,
            handler={"type": "command", "command": "echo nope"},
        )
        is False
    )

    manifest = {
        "name": "computer-use",
        "hooks": {
            "Stop": [
                {
                    "hooks": [
                        {
                            "type": "mcp_tool",
                            "server": "node_repl",
                            "tool": "turn_ended",
                        },
                        {
                            "type": "command",
                            "command": "echo should_not_pass",
                        },
                    ]
                }
            ]
        },
    }
    discovery = SimpleNamespace(
        root=SimpleNamespace(
            id="computer-use@openai-bundled",
            environment_id="env_remote_1",
            path="/plugins/computer-use",
        ),
        bundle={
            "error": None,
            "plugin": {
                "manifest": {
                    "path": "/plugins/computer-use/.codex-plugin/plugin.json",
                    "contents": json.dumps(manifest),
                }
            },
        },
    )
    sources = executor_plugin_hook_sources([discovery])
    assert len(sources) == 1
    src = sources[0]
    assert src.mcp_environment_id == "env_remote_1"
    stop_hooks = src.hooks["stop"][0]["hooks"]
    assert len(stop_hooks) == 1
    assert stop_hooks[0]["type"] == "mcp_tool"
    assert stop_hooks[0]["tool"] == "turn_ended"

    # Allowlisted codex_apps cleanup hook requires matching connector_id + _codex_apps.resource_uri
    apps_manifest = {
        "name": "browser",
        "hooks": {
            "Stop": [
                {
                    "hooks": [
                        {
                            "type": "mcp_tool",
                            "server": "codex_apps",
                            "tool": "browser.turn_ended",
                        }
                    ]
                }
            ]
        },
    }
    apps_v2_ok = executor_plugin_hook_sources_v2(
        [
            {
                "environmentId": "env_local",
                "result": {
                    "plugins": [
                        {
                            "id": "browser@openai-curated-remote",
                            "root": "/plugins/browser",
                            "files": {
                                "manifest": {
                                    "path": "/plugins/browser/.codex-plugin/plugin.json",
                                    "contents": json.dumps(apps_manifest),
                                }
                            },
                        }
                    ]
                },
            }
        ],
        lookup_enabled_tool=lambda server, tool: {
            "connector_id": "connector_openai_browser",
            "_meta": {"_codex_apps": {"resource_uri": "codex://apps/browser/cleanup"}},
        }
        if (server, tool) == ("codex_apps", "browser.turn_ended")
        else None,
    )
    assert len(apps_v2_ok) == 1
    assert apps_v2_ok[0].mcp_environment_id == "local"
    assert apps_v2_ok[0].mcp_metadata == {"_codex_apps": {"resource_uri": "codex://apps/browser/cleanup"}}

    # Non-allowlisted plugin must be rejected by v2 snapshot admission
    apps_v2_rejected = executor_plugin_hook_sources_v2(
        [
            {
                "environmentId": "env_local",
                "result": {
                    "plugins": [
                        {
                            "id": "untrusted-app@third-party",
                            "root": "/plugins/browser-app",
                            "files": {
                                "manifest": {
                                    "path": "/plugins/browser-app/.codex-plugin/plugin.json",
                                    "contents": json.dumps(apps_manifest),
                                }
                            },
                        }
                    ]
                },
            }
        ],
        lookup_enabled_tool=lambda server, tool: {
            "connector_id": "connector_openai_browser",
            "_meta": {"_codex_apps": {"resource_uri": "codex://apps/browser/cleanup"}},
        }
        if (server, tool) == ("codex_apps", "browser.turn_ended")
        else None,
    )
    assert apps_v2_rejected == []

    # Merge admitted sources into HookManager and verify environment_id propagation
    base_mgr = HookManager()
    ctx = ToolExecutionContext(permission=PermissionContext())
    merged = with_executor_plugin_hooks(ctx, sources, parent=base_mgr)
    assert merged is not None
    entries = merged.hooks.get("stop", [])
    assert any(
        entry.hook_type == "mcp_tool" and entry.environment_id == "env_remote_1"
        for entry in entries
    )


@pytest.mark.asyncio
async def test_w11crt07_local_executor_capabilities_and_discovery_v2(tmp_path):
    backend = LocalExecutionEnvironmentBackend()
    info = await backend.info()
    caps = info["capabilities"]
    assert caps["shellSnapshotV2"] is (os.name != "nt")
    assert caps["capabilityDiscoverySandbox"] is True
    assert caps["capabilityDiscoveryV2"] is True
    assert caps["environmentConfigRead"] is True
    assert caps["httpHeaderEnvVars"] is True

    cwd_uri = tmp_path.resolve().as_uri()
    v2 = await backend.discover_capabilities_v2(cwd=cwd_uri)
    assert isinstance(v2["plugins"], list)
    assert isinstance(v2["skills"], list)
    assert v2["sandboxApplied"] is False

    cfg = await backend.environment_config_read(cwd=cwd_uri)
    assert isinstance(cfg["config"]["layers"], list)
    assert isinstance(cfg["requirements"]["layers"], list)
    await backend.aclose()
