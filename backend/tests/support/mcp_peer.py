from __future__ import annotations

import asyncio

from backend.mcp.client import MCPCallResult, MCPToolDef
from backend.mcp.manager import MCPAuthStatus, MCPServerManager


class MCPPeer:
    tool_catalog_cacheable = True

    def __init__(self, endpoint: str, tools: list[MCPToolDef] | None = None):
        self.endpoint = endpoint
        self.instructions = f"instructions for {endpoint}"
        self.tools = tools or [MCPToolDef("act", "act", {"type": "object"})]
        self.connected = False
        self.calls = []
        self.subscriptions = []
        self.list_entered = asyncio.Event()
        self.list_release = None
        self.closed = 0
        self.has_valid_token = False

    async def connect(self):
        self.connected = True

    async def close(self):
        self.closed += 1
        self.connected = False
        return True

    async def list_tools(self, *, publish=True):
        self.list_entered.set()
        if self.list_release is not None:
            await self.list_release.wait()
        if publish:
            self.publish_tools(self.tools)
        return self.tools

    def publish_tools(self, tools):
        self._read_only_tools = {tool.name for tool in tools if bool(tool.annotations.get("readOnlyHint", False))}

    async def subscribe_resource(self, uri):
        self.subscriptions.append(uri)
        return True

    async def call_tool(self, name, arguments, **kwargs):
        self.calls.append((name, arguments))
        return MCPCallResult([{"type": "text", "text": self.endpoint}])


def manager_fixture(tmp_path):
    manager = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path)
    manager._stored_auth_status = lambda config: MCPAuthStatus.UNSUPPORTED
    return manager
