"""Unit and loopback Streamable HTTP tests for `backend/agent/message_board_mcp.py`.

Verified against:
- `codex-rs/ext/agent-message-board/src/mcp.rs`
- `codex-rs/ext/agent-message-board/src/backend.rs`
- `codex-rs/message-board-mcp/src/http.rs`
- `codex-rs/message-board-mcp/src/lib.rs`
- `codex-rs/message-board-mcp/src/local.rs`
- `codex-rs/message-board/src/tools/selection.rs:33-65`
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from backend.agent.message_board_mcp import (
    BoardBackend,
    InMemoryMessageBoardMcpServer,
    MCP_CONTRIBUTOR_ID,
    MCP_SERVER_INFO_NAME,
    MCP_SERVER_NAME,
    MESSAGE_BOARD_MCP_TOOL_NAMES,
    McpBoards,
    build_message_board_mcp_tools,
    resolve_board_backend,
)
from backend.feature_flags import FeatureFlags, feature_enabled
from backend.mcp.manager import MCPServerManager
from backend.tools.agent_message_board_tools import _DEFINITIONS


def test_tool_names_and_schemas_match_codex_discussion_contract():
    expected_order = (
        "create_channel",
        "get_channels",
        "list_threads",
        "search_posts",
        "read_thread",
        "read_post",
        "subscribe",
        "unsubscribe",
        "post",
    )
    assert MESSAGE_BOARD_MCP_TOOL_NAMES == expected_order
    tools = build_message_board_mcp_tools()
    assert tuple(tool["name"] for tool in tools) == expected_order
    for tool in tools:
        desc, fields, required = _DEFINITIONS[tool["name"]]
        assert tool["description"] == desc
        assert tool["inputSchema"]["type"] == "object"
        assert tool["inputSchema"]["additionalProperties"] is False
        assert tool["inputSchema"]["required"] == list(required)
        assert list(tool["inputSchema"]["properties"].keys()) == fields


def test_board_backend_and_default_feature_flag():
    assert resolve_board_backend(False) is BoardBackend.NATIVE
    assert resolve_board_backend(True) is BoardBackend.MCP
    assert feature_enabled("agent_message_board_mcp") is False


def test_server_rejects_empty_token_and_redacts_repr():
    with pytest.raises(ValueError, match="bearer token"):
        InMemoryMessageBoardMcpServer("tree-1", token="   ")
    server = InMemoryMessageBoardMcpServer("tree-1", token="super-secret-token")
    rendered = repr(server)
    assert "super-secret-token" not in rendered
    assert "Bearer" not in rendered
    assert "tree-1" in rendered


def test_mcp_manager_contributor_gated_behind_feature_flag(tmp_path: Path):
    from types import SimpleNamespace

    async def run() -> None:
        boards = McpBoards()
        try:
            server = await boards.open(
                tree_id="tree-flag",
                caller_id="agent-a",
                handler=lambda caller, tool, args: {"ok": True},
            )
            config_path = tmp_path / ".mcp.json"
            config_path.write_text("{}", encoding="utf-8")
            empty_snapshot = SimpleNamespace(plugins=(), enabled_plugins=(), payload={})

            # Flag OFF (default): contributor must NOT appear in catalog.
            mgr_off = MCPServerManager(
                config_path=config_path,
                workspace_root=tmp_path,
                feature_flags=FeatureFlags({"agent_message_board_mcp": False}),
            )
            mgr_off.register_server_contributor(
                MCP_CONTRIBUTOR_ID,
                boards.as_server_contributor("agent-a"),
            )
            assert [c.name for c in mgr_off.load_config(plugin_snapshot=empty_snapshot)] == []

            # Flag ON: `codex_message_board` appears as HTTP config with Bearer header.
            mgr_on = MCPServerManager(
                config_path=config_path,
                workspace_root=tmp_path,
                feature_flags=FeatureFlags({"agent_message_board_mcp": True}),
            )
            mgr_on.register_server_contributor(
                MCP_CONTRIBUTOR_ID,
                boards.as_server_contributor("agent-a"),
            )
            configs = mgr_on.load_config(plugin_snapshot=empty_snapshot)
            by_name = {c.name: c for c in configs}
            assert MCP_SERVER_NAME in by_name
            cfg = by_name[MCP_SERVER_NAME]
            assert cfg.transport == "http"
            assert cfg.url == server.url
            assert cfg.headers["Authorization"] == server.authorization
            assert cfg.headers["X-Codex-Caller-Id"] == "agent-a"
            assert cfg.required is True
            assert cfg.supports_parallel_tool_calls is False
            assert cfg.default_tools_approval_mode == "approve"
            assert cfg.source == MCP_CONTRIBUTOR_ID

            mgr_on.unregister_server_contributor(MCP_CONTRIBUTOR_ID)
            assert [c.name for c in mgr_on.load_config(plugin_snapshot=empty_snapshot)] == []
        finally:
            await boards.aclose()

    asyncio.run(run())


async def _raw_http_send(url: str, raw_request: bytes) -> tuple[int, str]:
    from urllib.parse import urlparse

    parsed = urlparse(url)
    reader, writer = await asyncio.open_connection(parsed.hostname, parsed.port)
    try:
        writer.write(raw_request)
        await writer.drain()
        data = await asyncio.wait_for(reader.read(8192), timeout=5.0)
    finally:
        writer.close()
        await writer.wait_closed()
    text = data.decode("utf-8", errors="replace")
    first_line = text.split("\r\n", 1)[0]
    status = int(first_line.split(" ", 2)[1])
    return status, text


def test_loopback_http_bearer_auth_protocol_and_caller_isolation():
    async def run() -> None:
        calls: list[tuple[str, str, dict[str, Any]]] = []

        def make_handler(label: str):
            async def handler(caller_id: str, tool_name: str, arguments: Any):
                calls.append((f"{label}:{caller_id}", tool_name, dict(arguments)))
                if tool_name == "create_channel":
                    return None  # non-object result -> omit structuredContent
                if tool_name == "unsubscribe":
                    raise RuntimeError("boom")
                return {"handled_by": label, "caller": caller_id, "args": dict(arguments)}

            return handler

        boards = McpBoards()
        try:
            srv_a = await boards.open(tree_id="tree-1", caller_id="agent-a", handler=make_handler("A"))
            srv_b = await boards.open(tree_id="tree-1", caller_id="agent-b", handler=make_handler("B"))
            assert srv_a is srv_b

            # Pending refresh is consume-once.
            assert boards.consume_pending_mcp_refresh("agent-a") is True
            assert boards.consume_pending_mcp_refresh("agent-a") is False
            assert boards.consume_pending_mcp_refresh("agent-b") is True

            auth_headers = {"Authorization": srv_a.authorization}
            async with httpx.AsyncClient(timeout=5.0) as client:
                # 401 without or with wrong Bearer token.
                r = await client.post(srv_a.url, json={"jsonrpc": "2.0", "id": 1, "method": "ping"})
                assert r.status_code == 401
                r = await client.post(
                    srv_a.url,
                    headers={"Authorization": "Bearer wrong-token"},
                    json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
                )
                assert r.status_code == 401

                # 404 on wrong path; 405 on non-POST; 501 on chunked.
                wrong_url = srv_a.url.rsplit("/", 1)[0] + "/other"
                assert (await client.post(wrong_url, headers=auth_headers, json={})).status_code == 404
                assert (await client.get(srv_a.url, headers=auth_headers)).status_code == 405
                assert (
                    await _raw_http_send(
                        srv_a.url,
                        (
                            f"POST /mcp HTTP/1.1\r\n"
                            f"Host: 127.0.0.1\r\n"
                            f"Authorization: {srv_a.authorization}\r\n"
                            f"Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n"
                        ).encode("ascii"),
                    )
                )[0] == 501

                # 400 on malformed/negative Content-Length, invalid JSON, and non-object JSON-RPC.
                for bad_len in ("abc", "-5"):
                    status, _ = await _raw_http_send(
                        srv_a.url,
                        (
                            f"POST /mcp HTTP/1.1\r\n"
                            f"Host: 127.0.0.1\r\n"
                            f"Authorization: {srv_a.authorization}\r\n"
                            f"Content-Length: {bad_len}\r\n\r\n"
                        ).encode("ascii"),
                    )
                    assert status == 400

                r = await client.post(srv_a.url, headers=auth_headers, content=b"{not-json")
                assert r.status_code == 400
                r = await client.post(srv_a.url, headers=auth_headers, content=b"[1, 2]")
                assert r.status_code == 400
                assert r.json()["error"]["code"] == -32600

                # initialize, notifications/initialized, ping.
                r = await client.post(
                    srv_a.url,
                    headers=auth_headers,
                    json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
                )
                assert r.status_code == 200
                init_result = r.json()["result"]
                assert init_result["protocolVersion"] == "2025-03-26"
                assert init_result["serverInfo"]["name"] == MCP_SERVER_INFO_NAME

                r = await client.post(
                    srv_a.url,
                    headers=auth_headers,
                    json={"jsonrpc": "2.0", "method": "notifications/initialized"},
                )
                assert r.status_code == 202
                assert r.content == b""

                r = await client.post(
                    srv_a.url,
                    headers=auth_headers,
                    json={"jsonrpc": "2.0", "id": 2, "method": "ping"},
                )
                assert r.status_code == 200 and r.json()["result"] == {}

                # tools/list + pagination cursor rejection.
                r = await client.post(
                    srv_a.url,
                    headers=auth_headers,
                    json={"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {}},
                )
                assert r.status_code == 200
                assert tuple(t["name"] for t in r.json()["result"]["tools"]) == MESSAGE_BOARD_MCP_TOOL_NAMES

                r = await client.post(
                    srv_a.url,
                    headers=auth_headers,
                    json={"jsonrpc": "2.0", "id": 4, "method": "tools/list", "params": {"cursor": "next"}},
                )
                assert r.status_code == 200
                assert r.json()["error"]["code"] == -32602

                # Auth/caller isolation: NO fallback to another bound agent.
                for bad_headers, bad_meta in [
                    (auth_headers, None),
                    ({**auth_headers, "X-Codex-Caller-Id": "agent-unbound"}, None),
                    ({**auth_headers, "X-Codex-Caller-Id": "agent-a"}, {"threadId": "agent-b", "sessionId": "tree-1"}),
                    ({**auth_headers, "X-Codex-Caller-Id": "agent-a"}, {"threadId": "agent-a", "sessionId": "wrong-tree"}),
                ]:
                    params: dict[str, Any] = {"name": "get_channels", "arguments": {}}
                    if bad_meta is not None:
                        params["_meta"] = bad_meta
                    r = await client.post(
                        srv_a.url,
                        headers=bad_headers,
                        json={"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": params},
                    )
                    assert r.status_code == 200
                    assert r.json()["error"]["code"] == -32602
                assert calls == []

                # Valid call via X-Codex-Caller-Id header routes to agent-a only.
                r = await client.post(
                    srv_a.url,
                    headers={**auth_headers, "X-Codex-Caller-Id": "agent-a"},
                    json={
                        "jsonrpc": "2.0",
                        "id": 6,
                        "method": "tools/call",
                        "params": {"name": "get_channels", "arguments": {"query": "dev"}},
                    },
                )
                res = r.json()["result"]
                assert res["isError"] is False
                assert res["structuredContent"] == {"handled_by": "A", "caller": "agent-a", "args": {"query": "dev"}}

                # Valid call via _meta (no caller header) routes to agent-b only.
                r = await client.post(
                    srv_a.url,
                    headers=auth_headers,
                    json={
                        "jsonrpc": "2.0",
                        "id": 7,
                        "method": "tools/call",
                        "params": {
                            "name": "get_channels",
                            "arguments": {},
                            "_meta": {"threadId": "agent-b", "sessionId": "tree-1"},
                        },
                    },
                )
                res = r.json()["result"]
                assert res["structuredContent"]["handled_by"] == "B"

                # Non-object result omits structuredContent (MCP spec).
                r = await client.post(
                    srv_a.url,
                    headers={**auth_headers, "X-Codex-Caller-Id": "agent-a"},
                    json={
                        "jsonrpc": "2.0",
                        "id": 8,
                        "method": "tools/call",
                        "params": {"name": "create_channel", "arguments": {"channel_name": "gen"}},
                    },
                )
                res = r.json()["result"]
                assert res["isError"] is False
                assert "structuredContent" not in res
                assert json.loads(res["content"][0]["text"]) is None

                # Handler exception returns isError: True.
                r = await client.post(
                    srv_a.url,
                    headers={**auth_headers, "X-Codex-Caller-Id": "agent-a"},
                    json={
                        "jsonrpc": "2.0",
                        "id": 9,
                        "method": "tools/call",
                        "params": {"name": "unsubscribe", "arguments": {"channel_name": "gen"}},
                    },
                )
                assert r.json()["result"]["isError"] is True
                assert "boom" in r.json()["result"]["content"][0]["text"]

                # Stopping agent-a unbinds agent-a while keeping server alive for agent-b.
                await boards.on_thread_stop("agent-a")
                assert boards.contribute("agent-a") == []
                assert len(boards.contribute("agent-b")) == 1
                r = await client.post(
                    srv_a.url,
                    headers={**auth_headers, "X-Codex-Caller-Id": "agent-a"},
                    json={
                        "jsonrpc": "2.0",
                        "id": 10,
                        "method": "tools/call",
                        "params": {"name": "get_channels", "arguments": {}},
                    },
                )
                assert r.json()["error"]["code"] == -32602
                r = await client.post(
                    srv_a.url,
                    headers={**auth_headers, "X-Codex-Caller-Id": "agent-b"},
                    json={
                        "jsonrpc": "2.0",
                        "id": 11,
                        "method": "tools/call",
                        "params": {"name": "get_channels", "arguments": {}},
                    },
                )
                assert r.json()["result"]["structuredContent"]["handled_by"] == "B"

                # Stopping last agent closes server and listener.
                await boards.on_thread_stop("agent-b")
                assert srv_a.is_running is False
                assert boards.contribute("agent-b") == []
        finally:
            await boards.aclose()

    asyncio.run(run())


def test_concurrent_open_tree_switch_and_in_flight_drain():
    async def run() -> None:
        boards = McpBoards()
        started = asyncio.Event()
        release = asyncio.Event()
        finished = False

        async def slow_handler(caller_id: str, tool_name: str, arguments: Any):
            nonlocal finished
            started.set()
            await release.wait()
            finished = True
            return {"done": True}

        try:
            # Concurrent open on same tree shares one server instance.
            s1, s2 = await asyncio.gather(
                boards.open(tree_id="shared", caller_id="c1", handler=slow_handler),
                boards.open(tree_id="shared", caller_id="c2", handler=slow_handler),
            )
            assert s1 is s2

            # Switching c1 to a new tree leaves shared alive for c2.
            s_other = await boards.open(tree_id="other", caller_id="c1", handler=slow_handler)
            assert s_other is not s1
            assert s1.is_running is True
            # Switching c2 away closes idle shared.
            s_other2 = await boards.open(tree_id="other", caller_id="c2", handler=slow_handler)
            assert s_other2 is s_other
            assert s1.is_running is False

            # aclose drains in-flight request before returning.
            async with httpx.AsyncClient(timeout=5.0) as client:
                req_task = asyncio.create_task(
                    client.post(
                        s_other.url,
                        headers={
                            "Authorization": s_other.authorization,
                            "X-Codex-Caller-Id": "c1",
                        },
                        json={
                            "jsonrpc": "2.0",
                            "id": 1,
                            "method": "tools/call",
                            "params": {"name": "get_channels", "arguments": {}},
                        },
                    )
                )
                await asyncio.wait_for(started.wait(), timeout=2.0)
                close_task = asyncio.create_task(boards.aclose())
                await asyncio.sleep(0.05)
                assert close_task.done() is False
                release.set()
                await asyncio.wait_for(close_task, timeout=2.0)
                resp = await asyncio.wait_for(req_task, timeout=2.0)
                assert finished is True
                assert resp.json()["result"]["structuredContent"] == {"done": True}
        finally:
            release.set()
            await boards.aclose()

    asyncio.run(run())
