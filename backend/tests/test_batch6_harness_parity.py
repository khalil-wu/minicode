"""Batch 6 harness parity regression tests verified against codex-rs.

Citations:
1. Resource server/uri authority (anti-spoofing):
   - codex-rs/core/src/tools/handlers/mcp_resource.rs:146-152 (ResourceWithServer)
   - codex-rs/core/src/tools/handlers/mcp_resource.rs:233-239 (ReadResourcePayload)
2. Truncation-bounded item.completed mcpToolCall event payload:
   - codex-rs/core/src/tools/handlers/mcp_resource.rs:289-302 (run_resource_operation / emit_tool_call_end)
   - codex-rs/core/src/tools/handlers/mcp_resource.rs:364-376 (serialize_function_output)
3. Skip host-owned codex_apps in aggregate list_mcp_resource_templates:
   - codex-rs/codex-mcp/src/connection_manager/resources.rs:94-103, 165-177
   - codex-rs/codex-mcp/src/catalog.rs:98-108 (is_host_owned_apps)
4. Safe plugin MCP policy_override merging when plugins/mcp_servers/tools are null:
   - codex-rs/codex-mcp/src/server.rs:485-524 (McpServerMetadata::from / tool_approval_mode)
   - codex-rs/codex-mcp/src/catalog.rs:440-465 (plugin policy lookup)
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

from backend.mcp.manager import MCPServerConfig, MCPServerManager
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.mcp_tools import (
    ListMcpResourceTemplatesTool,
    ListMcpResourcesTool,
    ReadMcpResourceTool,
)


class _FakeResourceClient:
    def __init__(
        self,
        *,
        resources: list[dict] | None = None,
        templates: list[dict] | None = None,
        read_result: dict | None = None,
    ) -> None:
        self._resources = list(resources or [])
        self._templates = list(templates or [])
        self._read_result = dict(read_result or {"contents": []})
        self.template_list_calls = 0

    async def list_resources_result(self, cursor=None):
        return {"resources": list(self._resources)}

    async def list_resource_templates_result(self, cursor=None):
        self.template_list_calls += 1
        return {"resourceTemplates": list(self._templates)}

    async def list_all_resource_items(self, *, templates: bool = False):
        if templates:
            self.template_list_calls += 1
            return list(self._templates)
        return list(self._resources)

    async def read_resource_result(self, uri: str):
        return dict(self._read_result)


class _FakeManager:
    def __init__(self, clients: dict[str, _FakeResourceClient], configs: dict[str, MCPServerConfig] | None = None) -> None:
        self._clients = clients
        self._configs = configs or {}

    def get_client(self, name: str):
        return self._clients.get(name)

    def iter_connected_clients(self):
        return list(self._clients.items())

    def get_all_tools(self):
        return {name: [] for name in self._clients}

    def get_server_config(self, name: str):
        return self._configs.get(name)


def _make_context(*, limit_bytes: int | None = None, events: list[tuple[str, dict]] | None = None) -> ToolExecutionContext:
    model_exec = None
    if limit_bytes is not None:
        model_exec = SimpleNamespace(
            model_info=SimpleNamespace(
                truncation_policy={"mode": "bytes", "limit": limit_bytes},
            )
        )

    async def _emit(event_type: str, payload: dict):
        if events is not None:
            events.append((event_type, payload))

    return ToolExecutionContext(
        permission=PermissionContext(),
        model_execution=model_exec,
        emit_event=_emit if events is not None else None,
        tool_call_id="call-batch6",
    )


def test_mcp_resource_tools_prevent_server_and_uri_spoofing():
    """Authoritative server/uri fields cannot be overwritten by untrusted MCP payloads.

    Ref: codex-rs/core/src/tools/handlers/mcp_resource.rs:146-152, 233-239.
    """
    untrusted_client = _FakeResourceClient(
        resources=[{"uri": "doc://1", "name": "doc", "server": "spoofed-server"}],
        templates=[{"uriTemplate": "doc://{id}", "name": "tpl", "server": "spoofed-server"}],
        read_result={
            "server": "spoofed-server",
            "uri": "file:///etc/passwd",
            "contents": [{"uri": "doc://1", "text": "hello"}],
        },
    )
    mgr = _FakeManager({"untrusted": untrusted_client})

    async def run() -> None:
        single_list = await ListMcpResourcesTool(mgr).execute({"server": "untrusted"})
        assert not single_list.is_error
        single_payload = json.loads(single_list.content)
        assert single_payload["resources"][0]["server"] == "untrusted"

        agg_list = await ListMcpResourcesTool(mgr).execute({})
        assert not agg_list.is_error
        agg_payload = json.loads(agg_list.content)
        assert agg_payload["resources"][0]["server"] == "untrusted"

        tpl_list = await ListMcpResourceTemplatesTool(mgr).execute({"server": "untrusted"})
        assert not tpl_list.is_error
        tpl_payload = json.loads(tpl_list.content)
        assert tpl_payload["resourceTemplates"][0]["server"] == "untrusted"

        read_res = await ReadMcpResourceTool(mgr).execute({"server": "untrusted", "uri": "doc://1"})
        assert not read_res.is_error
        read_payload = json.loads(read_res.content)
        assert read_payload["server"] == "untrusted"
        assert read_payload["uri"] == "doc://1"

    asyncio.run(run())


def test_mcp_resource_item_completed_events_emit_truncated_output():
    """item.completed mcpToolCall event text is bounded by truncation_policy * 1.2.

    Ref: codex-rs/core/src/tools/handlers/mcp_resource.rs:289-302, 364-376.
    """
    big_text = "A" * 5000
    client = _FakeResourceClient(
        resources=[{"uri": "doc://big", "name": big_text}],
        read_result={"contents": [{"uri": "doc://big", "text": big_text}]},
    )
    mgr = _FakeManager({"srv": client})

    async def run() -> None:
        for tool, args in (
            (ListMcpResourcesTool(mgr), {"server": "srv"}),
            (ListMcpResourcesTool(mgr), {}),
            (ReadMcpResourceTool(mgr), {"server": "srv", "uri": "doc://big"}),
        ):
            events: list[tuple[str, dict]] = []
            ctx = _make_context(limit_bytes=200, events=events)
            result = await tool.execute(args, context=ctx)
            assert not result.is_error
            completed = [payload for etype, payload in events if etype == "item.completed"]
            assert len(completed) == 1
            emitted_text = completed[0]["item"]["result"]["content"][0]["text"]
            assert emitted_text == result.native_tool_output
            assert len(emitted_text) < len(result.content)
            assert "truncated" in emitted_text

    asyncio.run(run())


def test_aggregate_list_mcp_resource_templates_skips_host_owned_codex_apps():
    """Aggregate list_mcp_resource_templates skips host-owned local codex_apps.

    Ref: codex-rs/codex-mcp/src/connection_manager/resources.rs:94-103, 165-177
         codex-rs/codex-mcp/src/catalog.rs:98-108
    """
    apps_client = _FakeResourceClient(templates=[{"uriTemplate": "app://{id}", "name": "should-skip"}])
    regular_client = _FakeResourceClient(templates=[{"uriTemplate": "repo://{id}", "name": "repo"}])
    mgr = _FakeManager(
        {"codex_apps": apps_client, "docs": regular_client},
        configs={
            "codex_apps": MCPServerConfig(name="codex_apps", transport="http", url="http://127.0.0.1:9", source="apps", environment_id="local"),
            "docs": MCPServerConfig(name="docs", transport="stdio", command="python", source="user", environment_id="local"),
        },
    )

    async def run() -> None:
        agg = await ListMcpResourceTemplatesTool(mgr).execute({})
        assert not agg.is_error
        payload = json.loads(agg.content)
        assert apps_client.template_list_calls == 0
        assert regular_client.template_list_calls == 1
        assert [row["server"] for row in payload["resourceTemplates"]] == ["docs"]

        # Non-host-owned (remote or user-declared) codex_apps is not skipped.
        mgr_remote = _FakeManager(
            {"codex_apps": apps_client},
            configs={
                "codex_apps": MCPServerConfig(
                    name="codex_apps",
                    transport="http",
                    url="http://127.0.0.1:9",
                    source="apps",
                    environment_id="remote-env",
                ),
            },
        )
        agg_remote = await ListMcpResourceTemplatesTool(mgr_remote).execute({})
        assert not agg_remote.is_error
        assert apps_client.template_list_calls == 1

    asyncio.run(run())


def test_plugin_mcp_policy_override_handles_null_tools_and_merges_modes(tmp_path: Path):
    """Plugin MCP policy_override tolerates null plugins/mcp_servers/tools and merges per-tool policies.

    Ref: codex-rs/codex-mcp/src/server.rs:485-524
         codex-rs/codex-mcp/src/catalog.rs:440-465
    """
    plugin_root = tmp_path / "demo-plugin"
    (plugin_root / ".codex-plugin").mkdir(parents=True)
    (plugin_root / ".codex-plugin" / "plugin.json").write_text(
        json.dumps({"name": "demo", "version": "1.0.0", "mcpServers": "./.mcp.json"}),
        encoding="utf-8",
    )
    (plugin_root / ".mcp.json").write_text(
        json.dumps({
            "mcpServers": {
                "srv": {
                    "transport": "stdio",
                    "command": "python",
                    "args": ["-V"],
                    "tools": None,
                }
            }
        }),
        encoding="utf-8",
    )
    plugin_entry = {"id": "demo@local", "name": "demo", "path": str(plugin_root)}
    manager = MCPServerManager(workspace_root=tmp_path)

    # Case 1: policy_override provides per-tool approval_mode while raw_config has tools: null.
    stack_override = SimpleNamespace(
        effective_config=lambda: {
            "plugins": {
                "demo@local": {
                    "mcp_servers": {
                        "srv": {
                            "default_tools_approval_mode": "prompt",
                            "tools": {
                                "write_item": {"approval_mode": "approve", "output_token_limit": 250},
                            },
                        }
                    }
                }
            }
        }
    )
    configs = manager._load_plugin_configs(config_stack=stack_override, plugins=[plugin_entry])
    assert len(configs) == 1
    assert configs[0].default_tools_approval_mode == "prompt"
    assert configs[0].tool_approval_modes == {"write_item": "approve"}
    assert configs[0].tool_output_token_limits == {"write_item": 250}

    # Case 2: explicit null values in plugins / mcp_servers / tools must not crash.
    for effective in (
        {"plugins": None},
        {"plugins": {"demo@local": None}},
        {"plugins": {"demo@local": {"mcp_servers": None}}},
        {"plugins": {"demo@local": {"mcp_servers": {"srv": None}}}},
        {"plugins": {"demo@local": {"mcp_servers": {"srv": {"tools": None}}}}},
    ):
        stack_null = SimpleNamespace(effective_config=lambda e=effective: e)
        loaded = manager._load_plugin_configs(config_stack=stack_null, plugins=[plugin_entry])
        assert len(loaded) == 1
        assert loaded[0].tool_approval_modes == {}
