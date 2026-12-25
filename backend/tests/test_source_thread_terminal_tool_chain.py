from __future__ import annotations

import asyncio
import json
import os
import struct
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.conversations.repository import ConversationRepository
from backend.mcp.client import MCPClient
from backend.mcp.registry import MCPToolProxy
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.codex_app_tools_service import _resolve_calling_thread_id, codex_app_tool_catalog, execute_codex_app_tool


@pytest.fixture
def repository(tmp_path):
    return ConversationRepository(tmp_path / "conversations")


def test_terminal_catalog_has_the_source_empty_argument_schema():
    spec = next(item for item in codex_app_tool_catalog() if item["name"] == "read_thread_terminal")
    assert spec["inputSchema"] == {"type": "object", "properties": {}, "additionalProperties": False}
    assert spec["description"].endswith("This tool takes no arguments.")


def test_executor_thread_identity_precedes_transport_session_metadata():
    assert _resolve_calling_thread_id({"threadId": "caller", "sessionId": "transport",
        "x-codex-turn-metadata": {"session_id": "transport"}}) == "caller"


@pytest.mark.asyncio
async def test_terminal_tool_rejects_invented_target_and_line_limit_without_reading_history(repository):
    for arguments in ({"threadId": "other"}, {"maxLines": 2}):
        result = await execute_codex_app_tool("read_thread_terminal", arguments, repository=repository,
            meta={"openai/threadId": "caller"})
        assert result == {"contentItems": [{"type": "inputText", "text": "read_thread_terminal takes no arguments."}], "success": False}


@pytest.mark.asyncio
@pytest.mark.parametrize("snapshot,expected,success", [
    ({"cwd": "/work", "shell": "/bin/zsh", "buffer": "$ printf selected\nselected\n$ ", "truncated": False},
        "App terminal snapshot for this thread:\ncwd: /work\nshell: /bin/zsh\n```text\n$ printf selected\nselected\n$ \n```", True),
    ({"cwd": "/work", "shell": "pwsh", "buffer": "tail", "truncated": True},
        "App terminal snapshot for this thread:\ncwd: /work\nshell: pwsh\nnote: output is truncated to the latest terminal buffer kept by the app.\n```text\ntail\n```", True),
    ({"cwd": "/work", "shell": "/bin/zsh", "buffer": "", "truncated": False},
        "App terminal snapshot for this thread:\ncwd: /work\nshell: /bin/zsh\n```text\n[terminal has no output yet]\n```", True),
    (None, "No app terminal session is attached to this thread yet.", False),
])
async def test_terminal_tool_uses_authenticated_pipe_and_caller_window(tmp_path, monkeypatch, repository, snapshot, expected, success):
    seen = []

    async def reply(reader, writer):
        try:
            size, = struct.unpack("<I", await reader.readexactly(4))
            seen.append(json.loads(await reader.readexactly(size)))
            body = json.dumps({"ok": True, "result": {"contentItems": [{"type": "inputText", "text": expected}], "success": success}}).encode()
            writer.write(struct.pack("<I", len(body)) + body)
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    owner = SimpleNamespace(window_instance_id="caller-window", conversation_repo=repository)
    manager = SimpleNamespace(execution_session_for_conversation=lambda identity: owner if identity == "caller" else None)
    metadata = {"x-codex-turn-metadata": {"session_id": "caller"}, "openai/toolCallId": "read-call"}
    # Keep AF_UNIX paths short even for parametrized cases. Use the pytest base
    # directory so a socket setup failure cannot leave a global temp directory.
    with tempfile.TemporaryDirectory(prefix="mc-terminal-", dir=tmp_path.parent) as directory:
        socket_path = Path(directory) / "app.sock"
        if sys.platform == "darwin":
            assert len(os.fsencode(socket_path)) < 104, "Use a shorter pytest --basetemp for macOS sockets"
        monkeypatch.setenv("MINICODE_APP_TOOLS_PIPE", str(socket_path))
        monkeypatch.setenv("MINICODE_APP_TOOLS_TOKEN", "owned-terminal-fixture")
        async with await asyncio.start_unix_server(reply, path=str(socket_path)):
            result = await execute_codex_app_tool("read_thread_terminal", {}, repository=repository,
                meta=metadata, ws_manager=manager)
            assert result == {"contentItems": [{"type": "inputText", "text": expected}], "success": success}
            assert seen[0]["params"] == {"name": "read_thread_terminal", "arguments": {}}
            assert seen[0]["_meta"] == {**metadata, "windowId": "caller-window"}
            assert seen[0]["token"] == "owned-terminal-fixture"


@pytest.mark.asyncio
async def test_unavailable_terminal_reports_the_source_failure_without_transcript_fallback(monkeypatch, repository):
    monkeypatch.delenv("MINICODE_APP_TOOLS_PIPE", raising=False)
    monkeypatch.delenv("CODEX_APP_TOOLS_PIPE_PATH", raising=False)
    result = await execute_codex_app_tool("read_thread_terminal", {}, repository=repository,
        meta={"openai/threadId": "caller"})
    assert result == {"contentItems": [{"type": "inputText", "text": "Failed to read the app terminal for this thread."}], "success": False}


@pytest.mark.asyncio
async def test_real_mcp_proxy_transmits_captured_executor_ids_to_stdio(tmp_path):
    peer = tmp_path / "metadata_peer.py"
    peer.write_text('''import json, sys
for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request: continue
    method = request["method"]
    if method == "initialize":
        result = {"protocolVersion": request["params"]["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "metadata-peer", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "read_thread_terminal", "description": "Observe executor identity", "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}}]}
    elif method == "tools/call":
        result = {"content": [{"type": "text", "text": json.dumps(request["params"]["_meta"])}]}
    else: result = {}
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
''', encoding="utf-8")
    client = MCPClient(
        "terminal-owner", command=sys.executable, args=["-B", "-u", str(peer)],
        workspace_root=tmp_path, cwd=str(tmp_path),
        env={name: os.environ[name] for name in (
            "TMP", "TEMP", "CFFIXED_USER_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME",
            "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
        ) if name in os.environ},
    )
    try:
        await client.connect()
        [definition] = await client.list_tools()
        proxy = MCPToolProxy("terminal-owner", definition, client)
        contexts = [ToolExecutionContext(permission=PermissionContext(), conversation_id=owner,
            session_id="transport-" + owner, tool_call_id="call-" + owner, turn_id="turn-" + owner,
            workspace_root=tmp_path) for owner in ("first", "second")]
        results = await asyncio.gather(*(proxy.execute({}, context=context) for context in contexts))
        for context, result in zip(contexts, results, strict=True):
            assert not result.is_error
            metadata = json.loads(result.mcp_result["content"][0]["text"])
            assert metadata == {"threadId": context.conversation_id, "sessionId": context.session_id,
                "callId": context.tool_call_id, "progressToken": context.tool_call_id}
        result = await client.call_tool("read_thread_terminal", {}, request_owner={
            "conversation_id": "actual", "session_id": "transport", "tool_call_id": "call"},
            request_meta={"threadId": "stale", "callId": "stale", "vendor/extra": "retained"})
        metadata = json.loads(result.content[0]["text"])
        assert metadata == {"threadId": "actual", "sessionId": "transport", "callId": "call",
            "progressToken": "call", "vendor/extra": "retained"}
    finally:
        assert await client.close()
