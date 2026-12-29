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


def test_catalog_rechecks_changed_schema_but_reuses_only_successful_checks(monkeypatch):
    from copy import deepcopy
    import backend.mcp.registry as module

    calls = []
    validator = module.validator_for({})

    class CheckCounter:
        @staticmethod
        def check_schema(schema):
            calls.append(deepcopy(schema))
            validator.check_schema(schema)

    monkeypatch.setattr(module, "validator_for", lambda schema: CheckCounter)
    params = {"type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"]}
    first = MCPToolDef("search", "Initial", deepcopy(params), {"readOnlyHint": True})
    registry = ToolRegistry()
    catalog = MCPToolRegistry(registry)
    assert catalog.register_server_tools("demo", [first], None) == 1
    original = registry.get_tool("mcp__demo__search")
    assert original.read_only
    second = MCPToolDef("search", "Replacement", deepcopy(params), {"readOnlyHint": False})
    assert catalog.register_server_tools("demo", [second], None) == 1
    current = registry.get_tool("mcp__demo__search")
    assert current is not original and not current.read_only
    assert current.description == "Replacement"
    assert calls == [params]

    second.input_schema["properties"]["q"]["type"] = "invalid"
    for _ in range(2):
        assert catalog.register_server_tools("demo", [second], None) == 0
        assert not registry.has_tool("mcp__demo__search")
    assert len(calls) == 3
    assert catalog.register_server_tools("demo", [first], None) == 1
    assert len(calls) == 3


def test_catalog_keeps_non_json_schema_values_out_of_validated_entries():
    registry = ToolRegistry()
    catalog = MCPToolRegistry(registry)
    valid = MCPToolDef("good", "Good", {"type": "object", "required": ["name"]})
    # A Python tuple serializes to the same JSON as a list but is not an array
    # to the schema validator.
    invalid = MCPToolDef("bad", "Bad", {"type": "object", "required": ("name",)})
    assert catalog.register_server_tools("test", [valid, invalid], None) == 1
    assert registry.has_tool("mcp__test__good")
    assert not registry.has_tool("mcp__test__bad")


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
