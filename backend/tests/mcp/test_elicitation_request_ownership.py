from __future__ import annotations

import asyncio
import json
import re
from types import SimpleNamespace

import anyio
import pytest
from mcp import types
from mcp.shared.message import ServerMessageMetadata, SessionMessage

from backend.bootstrap.app import AppBootstrap
from backend.hooks.manager import HookEvent, HookManager, _HookEntry
from backend.hooks.runners import HookExecutionResult
from backend.mcp.client import MCPClient, _LifecycleClientSession
from backend.permissions.context import PermissionContext
from backend.ws.turn_wait_state import TurnWaitState


@pytest.mark.asyncio
async def test_distinct_parallel_mcp_scopes_are_never_merged(monkeypatch):
    calls = []
    async def elicit(payload):
        calls.append(payload)
        return {"action": "accept", "content": {}}
    client = MCPClient("parallel", elicitation_handler=elicit)
    cancel_a, cancel_b = asyncio.Event(), asyncio.Event()
    owner = {"session_id": "session", "conversation_id": "conversation", "task_id": "task", "run_id": "run"}
    client._active_tool_request_owners = {1: {**owner, "cancel_event": cancel_a}, 2: {**owner, "cancel_event": cancel_b}}
    monkeypatch.setattr("backend.mcp.client.feature_enabled", lambda name: name == "mcp_elicitation")
    response = await client._sdk_elicitation_callback(SimpleNamespace(request_id=9),
        types.ElicitRequestFormParams(message="A asks", requestedSchema={"type": "object"}))
    cancel_b.set()
    assert isinstance(response, types.ErrorData) and response.code == -32002
    assert calls == [] and not cancel_a.is_set()
    client._active_tool_request_owners[2] = dict(client._active_tool_request_owners[1])
    assert client._active_callback_owner()["cancel_event"] is cancel_a
    client._active_tool_request_owners[3] = {}
    assert client._active_callback_owner() is None


@pytest.mark.asyncio
async def test_sdk_related_request_metadata_selects_original_parallel_owner(monkeypatch):
    server_write, client_read = anyio.create_memory_object_stream(10)
    client_write, server_read = anyio.create_memory_object_stream(10)
    cancel_a, cancel_b = asyncio.Event(), asyncio.Event()
    seen, started, release = [], asyncio.Event(), asyncio.Event()
    async def elicit(payload):
        seen.append(payload["_minicode_owner"])
        started.set()
        await release.wait()
        return {"action": "accept", "content": {"selected": True}}
    client = MCPClient("parallel", elicitation_handler=elicit)
    monkeypatch.setattr("backend.mcp.client.feature_enabled", lambda name: name == "mcp_elicitation")
    async with (
        server_write,
        client_read,
        client_write,
        server_read,
        _LifecycleClientSession(client_read, client_write, transport_closed=asyncio.Event(),
            cancellation_tasks=client._active_request_tasks,
            elicitation_callback=client._sdk_elicitation_callback) as sdk,
    ):
        sdk._tool_output_schemas.update(cell_a=None, cell_b=None)
        client._session, client._connected = sdk, True
        owner = {"session_id": "session", "conversation_id": "conversation", "task_id": "task", "run_id": "run"}
        a = asyncio.create_task(client.call_tool("cell_a", request_owner={**owner, "cancel_event": cancel_a}))
        request_a = await server_read.receive()
        b = asyncio.create_task(client.call_tool("cell_b", request_owner={**owner, "cancel_event": cancel_b}))
        request_b = await server_read.receive()
        try:
            await server_write.send(SessionMessage(types.JSONRPCMessage(types.JSONRPCRequest(
                jsonrpc="2.0", id="elicitation-A", method="elicitation/create",
                params={"message": "A asks", "requestedSchema": {"type": "object"}})),
                metadata=ServerMessageMetadata(related_request_id=request_a.message.root.id)))
            await asyncio.wait_for(started.wait(), 1)
            cancel_b.set()
            await asyncio.gather(b, return_exceptions=True)
            cancellation = await server_read.receive()
            assert cancellation.message.root.method == "notifications/cancelled"
            assert cancellation.message.root.params["requestId"] == request_b.message.root.id
            assert seen[0]["cancel_event"] is cancel_a
            assert not cancel_a.is_set() and not a.done()
            release.set()
            elicitation_response = await server_read.receive()
            assert elicitation_response.message.root.result == {"action": "accept", "content": {"selected": True}}
            await server_write.send(SessionMessage(types.JSONRPCMessage(types.JSONRPCResponse(
                jsonrpc="2.0", id=request_a.message.root.id,
                result={"content": [{"type": "text", "text": "A finished"}]}))))
            assert (await a).text == "A finished"
            assert client._active_callback_owner() is None
        finally:
            release.set()
            for task in (a, b):
                if not task.done():
                    task.cancel()
            await asyncio.gather(a, b, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("before,after", [("accept", None), ("cancel", None), (None, "accept"), (None, "cancel")])
async def test_elicitation_hook_decisions_and_typed_content_reach_sdk(before, after):
    observed = []
    typed = {"text": "value", "count": 0, "enabled": False}
    schema = {"type": "object", "properties": {"text": {"type": "string"}, "count": {"type": "integer"},
        "enabled": {"type": "boolean"}}, "required": ["text", "count", "enabled"]}
    manager = HookManager(hooks={event: [_HookEntry(matcher=re.compile(".*"), command="fixture")]
        for event in (HookEvent.ELICITATION, HookEvent.ELICITATION_RESULT)})
    async def execute(entry, event, fields, **kwargs):
        observed.append((event, fields))
        action = before if event == HookEvent.ELICITATION else after
        return HookExecutionResult(json.dumps({"action": action, "content": typed} if action else {}), "", 0)
    manager._execute_entry = execute
    class Session:
        turn_wait_state = TurnWaitState()
        sent = []
        async def send_payload(self, payload, **kwargs):
            self.sent.append(payload)
            self.turn_wait_state.pending_elicitations[payload["request_id"]].set_result({"action": "accept", "content": typed})
            return True
        async def emit_approval_cancelled_once(self, *args, **kwargs):
            pass
    session = Session()
    bootstrap = object.__new__(AppBootstrap)
    bootstrap._resolve_mcp_request_session = lambda payload: (session, {"conversation_id": "hook", "hook_manager": manager,
        "permission_context_provider": lambda: PermissionContext(mode="confirm", approval_policy="on-request")})
    result = await bootstrap._handle_mcp_elicitation({"prompt": "Fill form", "schema": schema, "_mcp_server_name": "server"})
    expected = after or before or "accept"
    assert result["action"] == expected
    assert result.get("content") == (typed if expected == "accept" else None)
    assert len(session.sent) == int(before is None)
    assert [event for event, _ in observed] == [HookEvent.ELICITATION, HookEvent.ELICITATION_RESULT]
    sdk = types.ElicitResult.model_validate(result)
    assert sdk.action == expected and sdk.content == result.get("content")
    assert session.turn_wait_state.pending_elicitations == {}
