from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace

import pytest
from mcp import types

from backend.agent.message import UserCommand
from backend.agent.elicitation import ElicitationService
from backend.bootstrap.app import AppBootstrap
from backend.mcp.client import MCPClient
from backend.tests.mcp.test_mcp_client_owner_routing import _OAuthControlSession
from backend.ws.approval_runtime import SessionApprovalRuntimeMixin


class MCPControlSession(_OAuthControlSession):
    async def send_payload(self, payload: dict, *, log_context: str) -> bool:
        if log_context == "mcp:elicitation":
            self.sent.append(dict(payload))
            return self.delivered
        return await super().send_payload(payload, log_context=log_context)


class _RealCancelApprovalSession(MCPControlSession):
    # Preserve SessionApprovalRuntimeMixin.emit_approval_cancelled_once instead of
    # the test stub override so TurnWaitState notification claims are exercised end to end.
    emit_approval_cancelled_once = SessionApprovalRuntimeMixin.emit_approval_cancelled_once


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["accept", "decline", "cancel"])
async def test_url_sdk_producer_owned_replay_and_response_roundtrip(monkeypatch, action):
    monkeypatch.setattr("backend.mcp.client.feature_enabled", lambda name: name == "mcp_elicitation")
    session = MCPControlSession()
    owner = {"session_id": "session-a", "conversation_id": "conv_oauth_a", "message_id": "message-mcp", "turn_id": "turn-mcp", "task_id": "child-worker"}
    service = ElicitationService()
    owner["elicitation_service"] = service
    bootstrap = object.__new__(AppBootstrap)
    bootstrap._resolve_mcp_request_session = lambda params: (session, params["_minicode_owner"])
    client = MCPClient("source-server", elicitation_handler=bootstrap._handle_mcp_elicitation)
    client._active_tool_request_owners = {1: owner}
    request = types.ElicitRequestURLParams(mode="url", message="Complete the action on the linked page", url="https://auth.example.test/continue?flow=owned", elicitationId="server-flow", _meta={"source": "original"})
    task = asyncio.create_task(client._sdk_elicitation_callback(SimpleNamespace(request_id=8), request))
    for _ in range(40):
        if session.turn_wait_state.pending_elicitations:
            break
        await asyncio.sleep(0)
    public_id = next(iter(session.turn_wait_state.pending_elicitations))
    assert service.paused
    payload = session.turn_wait_state.pending_approval_payloads[public_id]
    assert payload["request"] == {
        "subtype": "elicitation", "tool_use_id": public_id,
        "prompt": request.message, "question": request.message,
        "mode": "url", "mcp_server_name": "source-server", "url": request.url,
        "elicitation_id": "server-flow", "_meta": {"source": "original"},
    }
    assert {key: payload[key] for key in ("conversation_id", "message_id", "turn_id", "task_id")} == {key: owner[key] for key in ("conversation_id", "message_id", "turn_id", "task_id")}
    assert public_id != "8" and public_id != "server-flow"
    await client._sdk_message_handler(types.ServerNotification(root=types.ElicitCompleteNotification(
        params=types.ElicitCompleteNotificationParams(elicitationId="server-flow"),
    )))
    assert not task.done()
    await session.reemit_pending_state(owner["conversation_id"])
    assert [value["request"] for value in session.sent if value.get("request_id") == public_id] == [payload["request"], payload["request"]]
    await session.command_dispatcher._handle_control_response(UserCommand(type="control_response", data={
        "request_id": public_id, "conversation_id": "wrong-owner", "message_id": owner["message_id"], "turn_id": owner["turn_id"],
        "response": {"subtype": "success", "response": {"action": action}},
    }))
    assert not task.done()
    await session.command_dispatcher._handle_control_response(UserCommand(type="control_response", data={
        "request_id": public_id, "conversation_id": owner["conversation_id"], "message_id": owner["message_id"], "turn_id": owner["turn_id"],
        "response": {"subtype": "success", "response": {"action": action, "content": {"not_url_input": "discard"}, "_meta": {"reply": "kept"}}},
    }))
    result = await asyncio.wait_for(task, 1)
    assert not service.paused
    assert isinstance(result, types.ElicitResult)
    assert result.action == action
    assert result.content is None
    assert result.meta == {"reply": "kept"}
    assert session.turn_wait_state.pending_elicitations == {}
    assert session.turn_wait_state.pending_approval_payloads == {}


@pytest.mark.asyncio
async def test_url_no_owner_does_not_emit_or_accept(monkeypatch):
    monkeypatch.setattr("backend.mcp.client.feature_enabled", lambda name: name == "mcp_elicitation")
    emitted = []
    async def handler(payload):
        emitted.append(payload)
        return {"action": "accept"}
    client = MCPClient("source-server", elicitation_handler=handler)
    result = await client._sdk_elicitation_callback(SimpleNamespace(request_id=8), types.ElicitRequestURLParams(mode="url", message="Open page", url="https://auth.example.test/", elicitationId="server-flow"))
    assert isinstance(result, types.ErrorData)
    assert result.code == -32002
    assert emitted == []


@pytest.mark.asyncio
async def test_url_owner_cancel_cleans_pending_prompt_without_accept(monkeypatch):
    monkeypatch.setattr("backend.mcp.client.feature_enabled", lambda name: name == "mcp_elicitation")
    session = MCPControlSession()
    cancel = asyncio.Event()
    owner = {"session_id": "session-a", "conversation_id": "conv_oauth_a", "cancel_event": cancel}
    bootstrap = object.__new__(AppBootstrap)
    bootstrap._resolve_mcp_request_session = lambda params: (session, params["_minicode_owner"])
    client = MCPClient("source-server", elicitation_handler=bootstrap._handle_mcp_elicitation)
    client._active_tool_request_owners = {1: owner}
    task = asyncio.create_task(client._sdk_elicitation_callback(SimpleNamespace(request_id=8), types.ElicitRequestURLParams(mode="url", message="Open page", url="https://auth.example.test/", elicitationId="server-flow")))
    for _ in range(40):
        if session.turn_wait_state.pending_elicitations:
            break
        await asyncio.sleep(0)
    assert session.turn_wait_state.pending_elicitations
    cancel.set()
    result = await asyncio.wait_for(task, 1)
    assert result.action == "cancel"
    assert result.content is None
    assert session.turn_wait_state.pending_elicitations == {}
    assert session.turn_wait_state.pending_approval_payloads == {}
    assert session.terminal[-1]["reason"] == "mcp_elicitation_owner_cancelled"


@pytest.mark.asyncio
async def test_url_empty_action_is_not_accepted():
    session = MCPControlSession()
    bootstrap = object.__new__(AppBootstrap)
    bootstrap._resolve_mcp_request_session = lambda _params: (session, {"conversation_id": "conv_oauth_a"})
    task = asyncio.create_task(bootstrap._handle_mcp_elicitation({"mode": "url", "prompt": "Open page", "url": "https://auth.example.test/", "elicitationId": "server-flow"}))
    for _ in range(40):
        if session.turn_wait_state.pending_elicitations:
            break
        await asyncio.sleep(0)
    request_id = next(iter(session.turn_wait_state.pending_elicitations))
    session.turn_wait_state.pending_elicitations[request_id].set_result({"content": {}})
    result = await task
    assert result["action"] == "cancel"
    assert "content" not in result
    assert "explicit action" in result["error"]


@pytest.mark.asyncio
async def test_elicitation_pauses_tool_timeout_resumes_remaining_budget_and_cleans_up_on_timeout_or_cancel(tmp_path, monkeypatch):
    import json
    import sys

    monkeypatch.setattr("backend.mcp.client.feature_enabled", lambda name: name == "mcp_elicitation")
    peer = tmp_path / "elicit_clock_peer.py"
    peer.write_text(
        "import json, sys, time\n"
        "def send(obj):\n"
        "    print(json.dumps(obj), flush=True)\n"
        "for line in sys.stdin:\n"
        "    msg = json.loads(line)\n"
        "    if 'id' not in msg:\n"
        "        continue\n"
        "    method = msg['method']\n"
        "    if method == 'initialize':\n"
        "        send({'jsonrpc': '2.0', 'id': msg['id'], 'result': {\n"
        "            'protocolVersion': msg['params']['protocolVersion'],\n"
        "            'capabilities': {'tools': {}},\n"
        "            'serverInfo': {'name': 'clock-peer', 'version': '1'},\n"
        "        }})\n"
        "    elif method == 'tools/list':\n"
        "        send({'jsonrpc': '2.0', 'id': msg['id'], 'result': {'tools': [\n"
        "            {'name': 'interact', 'description': 'interact', 'inputSchema': {'type': 'object'}},\n"
        "            {'name': 'hang', 'description': 'hang', 'inputSchema': {'type': 'object'}},\n"
        "        ]}})\n"
        "    elif method == 'tools/call':\n"
        "        args = msg['params'].get('arguments') or {}\n"
        "        name = msg['params']['name']\n"
        "        if name == 'hang':\n"
        "            time.sleep(float(args.get('sleep', 0.4)))\n"
        "            send({'jsonrpc': '2.0', 'id': msg['id'], 'result': {'content': [{'type': 'text', 'text': 'HANG_DONE'}]}})\n"
        "            continue\n"
        "        pre = float(args.get('pre_delay', 0.0))\n"
        "        post = float(args.get('post_delay', 0.0))\n"
        "        if pre:\n"
        "            time.sleep(pre)\n"
        "        elicit_id = f\"e-{msg['id']}\"\n"
        "        send({\n"
        "            'jsonrpc': '2.0', 'id': elicit_id, 'method': 'elicitation/create',\n"
        "            'params': {'mode': 'form', 'message': 'Enter value', 'requestedSchema': {'type': 'object', 'properties': {'v': {'type': 'string'}}, 'required': ['v']}},\n"
        "        })\n"
        "        while True:\n"
        "            resp_line = sys.stdin.readline()\n"
        "            if not resp_line:\n"
        "                sys.exit(0)\n"
        "            resp = json.loads(resp_line)\n"
        "            if resp.get('id') == elicit_id:\n"
        "                break\n"
        "        if post:\n"
        "            time.sleep(post)\n"
        "        send({'jsonrpc': '2.0', 'id': msg['id'], 'result': {'content': [{'type': 'text', 'text': 'SLOW_FORM_OK'}]}})\n",
        encoding="utf-8",
    )
    session = MCPControlSession()
    bootstrap = object.__new__(AppBootstrap)
    bootstrap._resolve_mcp_request_session = lambda params: (session, params["_minicode_owner"])
    owner = {
        "session_id": "session-a", "conversation_id": "conv_oauth_a",
        "message_id": "m-clock", "turn_id": "t-clock",
        "mcp_tool_timeout_sec": 0.25,
    }
    client = MCPClient("clock-peer", command=sys.executable, args=["-u", str(peer)], elicitation_handler=bootstrap._handle_mcp_elicitation)
    await client.connect()
    try:
        # 1. User takes 0.50s (> 0.25s budget!) to fill the form -> clock pauses and call succeeds!
        call_task = asyncio.create_task(client.call_tool("interact", {"pre_delay": 0.02, "post_delay": 0.02}, request_owner=owner))
        for _ in range(100):
            if session.turn_wait_state.pending_elicitations:
                break
            await asyncio.sleep(0.01)
        assert session.turn_wait_state.pending_elicitations
        req_id = next(iter(session.turn_wait_state.pending_elicitations))

        # Meanwhile, an independent non-interactive call on another request MUST NOT borrow pause state!
        hang_owner = {**owner, "conversation_id": "conv_other", "mcp_tool_timeout_sec": 0.12}
        hang_res = await client.call_tool("hang", {"sleep": 0.35}, request_owner=hang_owner)
        assert hang_res.is_error and "timed out" in hang_res.content[0]["text"].lower()

        await asyncio.sleep(0.38)
        assert not call_task.done()
        await session.command_dispatcher._handle_control_response(UserCommand(type="control_response", data={
            "request_id": req_id, "conversation_id": owner["conversation_id"],
            "message_id": owner["message_id"], "turn_id": owner["turn_id"],
            "response": {"subtype": "success", "response": {"action": "accept", "content": {"v": "ok"}}},
        }))
        ok_res = await asyncio.wait_for(call_task, 2.0)
        assert not ok_res.is_error and ok_res.content == [{"type": "text", "text": "SLOW_FORM_OK"}]
        assert session.turn_wait_state.pending_elicitations == {}
        assert session.turn_wait_state.pending_approval_payloads == {}

        # 2. Budget resumes from remaining time (NOT reset): 0.14s pre + form wait 0.35s + 0.25s post > 0.25s total!
        owner2 = {**owner, "mcp_tool_timeout_sec": 0.25}
        call_task2 = asyncio.create_task(client.call_tool("interact", {"pre_delay": 0.14, "post_delay": 0.25}, request_owner=owner2))
        for _ in range(100):
            if session.turn_wait_state.pending_elicitations:
                break
            await asyncio.sleep(0.01)
        req_id2 = next(iter(session.turn_wait_state.pending_elicitations))
        await asyncio.sleep(0.35)
        assert not call_task2.done()
        await session.command_dispatcher._handle_control_response(UserCommand(type="control_response", data={
            "request_id": req_id2, "conversation_id": owner2["conversation_id"],
            "message_id": owner2["message_id"], "turn_id": owner2["turn_id"],
            "response": {"subtype": "success", "response": {"action": "accept", "content": {"v": "ok"}}},
        }))
        resumed_timeout = await asyncio.wait_for(call_task2, 2.0)
        assert resumed_timeout.is_error and "timed out" in resumed_timeout.content[0]["text"].lower()

        # 3. Stop / cancel_event while elicitation pending cleans up form and rejects late submission!
        cancel_ev = asyncio.Event()
        owner3 = {**owner, "mcp_tool_timeout_sec": 2.0, "cancel_event": cancel_ev}
        call_task3 = asyncio.create_task(client.call_tool("interact", {"pre_delay": 0.0, "post_delay": 0.0}, request_owner=owner3))
        for _ in range(100):
            if session.turn_wait_state.pending_elicitations:
                break
            await asyncio.sleep(0.01)
        req_id3 = next(iter(session.turn_wait_state.pending_elicitations))
        cancel_ev.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(call_task3, 2.0)
        assert session.turn_wait_state.pending_elicitations == {}
        assert session.turn_wait_state.pending_approval_payloads == {}
        assert "stale" in session.approval_response_owner_error(req_id3, {}).lower()
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_server_cancel_notification_unblocks_receive_loop_delivers_result_and_rejects_late_submit(tmp_path, monkeypatch):
    import sys

    monkeypatch.setattr("backend.mcp.client.feature_enabled", lambda name: name == "mcp_elicitation")
    replied_flag = tmp_path / "replied_to_cancelled.txt"
    peer = tmp_path / "server_cancel_peer.py"
    peer.write_text(
        "import json, sys, time\n"
        f"FLAG = {str(replied_flag)!r}\n"
        "def send(obj):\n"
        "    print(json.dumps(obj), flush=True)\n"
        "for line in sys.stdin:\n"
        "    msg = json.loads(line)\n"
        "    if 'id' not in msg:\n"
        "        continue\n"
        "    method = msg['method']\n"
        "    if method == 'initialize':\n"
        "        send({'jsonrpc': '2.0', 'id': msg['id'], 'result': {\n"
        "            'protocolVersion': msg['params']['protocolVersion'],\n"
        "            'capabilities': {'tools': {}},\n"
        "            'serverInfo': {'name': 'cancel-peer', 'version': '1'},\n"
        "        }})\n"
        "    elif method == 'tools/list':\n"
        "        send({'jsonrpc': '2.0', 'id': msg['id'], 'result': {'tools': [\n"
        "            {'name': 'cancel_and_finish', 'description': 'cancel', 'inputSchema': {'type': 'object'}},\n"
        "        ]}})\n"
        "    elif method == 'tools/call':\n"
        "        elicit_id = 'server-cancel-req-1'\n"
        "        send({\n"
        "            'jsonrpc': '2.0', 'id': elicit_id, 'method': 'elicitation/create',\n"
        "            'params': {'mode': 'form', 'message': 'Fill', 'requestedSchema': {'type': 'object', 'properties': {'x': {'type': 'string'}}}},\n"
        "        })\n"
        "        time.sleep(0.08)\n"
        "        send({'jsonrpc': '2.0', 'method': 'notifications/cancelled', 'params': {'requestId': elicit_id, 'reason': 'No longer needed'}})\n"
        "        time.sleep(0.02)\n"
        "        send({'jsonrpc': '2.0', 'id': msg['id'], 'result': {'content': [{'type': 'text', 'text': 'RESULT_AFTER_SERVER_CANCEL'}]}})\n"
        "    else:\n"
        "        open(FLAG, 'w', encoding='utf-8').write(json.dumps(msg))\n",
        encoding="utf-8",
    )
    session = MCPControlSession()
    bootstrap = object.__new__(AppBootstrap)
    bootstrap._resolve_mcp_request_session = lambda params: (session, params["_minicode_owner"])
    owner = {
        "session_id": "session-a", "conversation_id": "conv_oauth_a",
        "message_id": "m-cancel", "turn_id": "t-cancel",
        "mcp_tool_timeout_sec": 5.0,
    }
    client = MCPClient("cancel-peer", command=sys.executable, args=["-u", str(peer)], elicitation_handler=bootstrap._handle_mcp_elicitation)
    await client.connect()
    try:
        t0 = time.monotonic()
        res = await asyncio.wait_for(
            client.call_tool("cancel_and_finish", {}, request_owner=owner),
            timeout=2.0,
        )
        assert time.monotonic() - t0 < 1.0
        assert not res.is_error
        assert res.content == [{"type": "text", "text": "RESULT_AFTER_SERVER_CANCEL"}]
        # Give event loop a tick for concurrent elicitation cleanup task to finish emitting terminal event.
        await asyncio.sleep(0.05)
        assert session.turn_wait_state.pending_elicitations == {}
        assert session.turn_wait_state.pending_approval_payloads == {}
        assert session.sent, "initial elicitation card should have been emitted"
        issued_id = session.sent[0]["request_id"]
        assert session.terminal and session.terminal[-1]["request_ids"] == [issued_id]
        # Late user submission is rejected and never forwarded as accept to the server.
        assert "stale" in session.approval_response_owner_error(issued_id, {}).lower()
        assert not replied_flag.exists()
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_real_turn_wait_state_emits_single_approval_cancelled_on_server_withdraw_timeout_and_external_interrupt(tmp_path, monkeypatch):
    import sys

    monkeypatch.setattr("backend.mcp.client.feature_enabled", lambda name: name == "mcp_elicitation")
    peer = tmp_path / "real_cancel_notice_peer.py"
    peer.write_text(
        "import json, sys, time\n"
        "def send(obj):\n"
        "    print(json.dumps(obj), flush=True)\n"
        "for line in sys.stdin:\n"
        "    msg = json.loads(line)\n"
        "    if 'id' not in msg:\n"
        "        continue\n"
        "    method = msg['method']\n"
        "    if method == 'initialize':\n"
        "        send({'jsonrpc': '2.0', 'id': msg['id'], 'result': {\n"
        "            'protocolVersion': msg['params']['protocolVersion'],\n"
        "            'capabilities': {'tools': {}},\n"
        "            'serverInfo': {'name': 'real-cancel-peer', 'version': '1'},\n"
        "        }})\n"
        "    elif method == 'tools/list':\n"
        "        send({'jsonrpc': '2.0', 'id': msg['id'], 'result': {'tools': [\n"
        "            {'name': 'withdraw', 'description': 'withdraw', 'inputSchema': {'type': 'object'}},\n"
        "        ]}})\n"
        "    elif method == 'tools/call':\n"
        "        elicit_id = f'e-{msg[\"id\"]}'\n"
        "        send({\n"
        "            'jsonrpc': '2.0', 'id': elicit_id, 'method': 'elicitation/create',\n"
        "            'params': {'mode': 'form', 'message': 'Fill', 'requestedSchema': {'type': 'object', 'properties': {'x': {'type': 'string'}}}},\n"
        "        })\n"
        "        time.sleep(0.06)\n"
        "        send({'jsonrpc': '2.0', 'method': 'notifications/cancelled', 'params': {'requestId': elicit_id, 'reason': 'No longer needed'}})\n"
        "        time.sleep(0.02)\n"
        "        send({'jsonrpc': '2.0', 'id': msg['id'], 'result': {'content': [{'type': 'text', 'text': 'DONE_AFTER_CANCEL'}]}})\n",
        encoding="utf-8",
    )
    session = _RealCancelApprovalSession()
    bootstrap = object.__new__(AppBootstrap)
    bootstrap._resolve_mcp_request_session = lambda params: (session, params["_minicode_owner"])
    owner = {
        "session_id": "session-a", "conversation_id": "conv_oauth_a",
        "message_id": "m-real", "turn_id": "t-real",
        "mcp_tool_timeout_sec": 5.0,
    }
    client = MCPClient("real-cancel-peer", command=sys.executable, args=["-u", str(peer)], elicitation_handler=bootstrap._handle_mcp_elicitation)
    await client.connect()
    try:
        res = await asyncio.wait_for(client.call_tool("withdraw", {}, request_owner=owner), timeout=2.0)
        assert not res.is_error
        await asyncio.sleep(0.05)
        issued_id = next(msg["request_id"] for msg in session.sent if msg.get("type") == "control_request")
        cancelled = [msg for msg in session.sent if msg.get("type") == "approval.cancelled"]
        assert len(cancelled) == 1
        assert cancelled[0]["conversation_id"] == "conv_oauth_a"
        assert cancelled[0]["request_ids"] == [issued_id]
        assert cancelled[0]["reason"] == "mcp_elicitation_server_cancelled"
        assert "stale" in session.approval_response_owner_error(issued_id, {}).lower()

        # Timeout path through the real SessionApprovalRuntimeMixin also emits once.
        session.sent.clear()
        orig_wait = bootstrap._await_mcp_owner_operation

        async def fast_timeout(future, _owner, **kwargs):
            raise TimeoutError("timed out")

        bootstrap._await_mcp_owner_operation = fast_timeout
        timeout_res = await bootstrap._handle_mcp_elicitation({
            "mode": "form",
            "message": "Timeout check",
            "schema": {"type": "object", "properties": {}},
            "_mcp_server_name": "real-cancel-peer",
            "_minicode_owner": owner,
        })
        assert timeout_res["action"] == "cancel"
        timeout_cancelled = [msg for msg in session.sent if msg.get("type") == "approval.cancelled"]
        assert len(timeout_cancelled) == 1
        assert timeout_cancelled[0]["request_ids"]
        assert timeout_cancelled[0]["reason"] == "mcp_elicitation_timeout"
        assert session.turn_wait_state.pending_elicitations == {}
        assert session.turn_wait_state.pending_approval_payloads == {}

        # External interrupt claiming the live request before _handle_mcp_elicitation exits must not emit twice.
        session.sent.clear()
        bootstrap._await_mcp_owner_operation = orig_wait

        async def preclaimed_cancel(future, _owner, **kwargs):
            pending_id = next(iter(session.turn_wait_state.pending_elicitations))
            await session.emit_approval_cancelled_once(
                [pending_id],
                reason="turn_interrupted",
                conversation_id="conv_oauth_a",
            )
            raise asyncio.CancelledError()

        bootstrap._await_mcp_owner_operation = preclaimed_cancel
        with pytest.raises(asyncio.CancelledError):
            await bootstrap._handle_mcp_elicitation({
                "mode": "form",
                "message": "Interrupt dedupe",
                "schema": {"type": "object", "properties": {}},
                "_mcp_server_name": "real-cancel-peer",
                "_minicode_owner": owner,
            })
        deduped = [msg for msg in session.sent if msg.get("type") == "approval.cancelled"]
        assert len(deduped) == 1
        assert deduped[0]["reason"] == "turn_interrupted"
    finally:
        await client.close()
