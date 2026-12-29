from __future__ import annotations

import asyncio

import pytest

from backend.mcp.client import MCPClient, MCPToolDef
from backend.mcp.registry import MCPToolRegistry
from backend.tools.registry import ToolRegistry


@pytest.mark.parametrize("schema", [{"type": "oops"}, {"type": "object", "required": "value"}, {"type": "array"}])
def test_invalid_mcp_schema_is_excluded_before_model_request(tmp_path, caplog, schema):
    registry = ToolRegistry()
    bridge = MCPToolRegistry(registry)
    count = bridge.register_server_tools("audit", [
        MCPToolDef(name="bad", description="Bad", input_schema=schema),
        MCPToolDef(name="good", description="Good", input_schema={"type": "object", "properties": {}}),
    ], None)
    assert count == 1
    assert not registry.has_tool("mcp__audit__bad")
    assert registry.has_tool("mcp__audit__good")
    assert "mcp__audit__bad" in caplog.text


def test_mcp_pagination_has_codex_catalog_and_cursor_limits() -> None:
    client = object.__new__(MCPClient)
    client.server_name = "bounded-server"

    async def too_many_items(_method, _params):
        return {"tools": [{"name": "tool"}] * 2049}

    client._request = too_many_items
    try:
        asyncio.run(client._paged("tools/list", "tools"))
    except ConnectionError as exc:
        assert "catalog limit" in str(exc)
    else:
        raise AssertionError("MCP catalog limit was not enforced")

    async def oversized_cursor(_method, _params):
        return {"tools": [], "nextCursor": "x" * (64 * 1024 + 1)}

    client._request = oversized_cursor
    try:
        asyncio.run(client._paged("tools/list", "tools"))
    except ConnectionError as exc:
        assert "pagination cursor" in str(exc)
    else:
        raise AssertionError("MCP cursor limit was not enforced")
