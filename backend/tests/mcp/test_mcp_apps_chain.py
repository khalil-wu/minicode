from __future__ import annotations

import asyncio
from copy import deepcopy
import json
from pathlib import Path
import sys
from types import SimpleNamespace

import httpx
import pytest
from starlette.websockets import WebSocket

from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.mcp.app_runtime import MCPAppRuntime
from backend.mcp.app_ui import MCPAppError, parse_app_resource, registered_app_declaration
from backend.mcp.manager import MCPServerConfig, MCPServerManager
from backend.mcp.registry import MCPToolRegistry
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox.policy import SandboxPolicy
from backend.tests.fixtures.mcp_apps_peer import CSP, URI
from backend.tools.registry import ToolRegistry

PEER = Path(__file__).parents[1] / "fixtures/mcp_apps_peer.py"

async def owned_invocation(tmp_path, *, read_only=False, elicitation_handler=None, session_id="", conversation_id="conversation", store_id="owned-store"):
    manager = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path, elicitation_handler=elicitation_handler)
    config = MCPServerConfig("owned", command=sys.executable, args=["-u", str(PEER), str(tmp_path / "peer.jsonl")])
    await manager.start_server(config)
    registry = ToolRegistry()
    adapter = MCPToolRegistry(registry, mcp_manager=manager)
    adapter.register_server_tools("owned", manager.get_all_tools()["owned"], manager.get_client("owned"))
    runtime = MCPAppRuntime()
    run = RunContext(mcp_app_runtime=runtime, mcp_manager=manager, is_subagent=read_only)
    context = ToolExecutionContext(PermissionContext(mode="bypass"), workspace_root=tmp_path, session_id=session_id,
        conversation_id=conversation_id, tool_call_id="actual-call", metadata={"conversation_store_id": store_id}, run_context=run,
        sandbox_policy=SandboxPolicy(disable_os_sandbox=True, workspace_root=tmp_path))
    result = await registry.get_tool("mcp__owned__counter").execute({"value": 7}, context=context)
    assert not result.is_error, result.content
    return manager, runtime, context, result

@pytest.mark.asyncio
async def test_real_stdio_app_outlives_turn_catalog_and_preserves_private_ui_boundary(tmp_path):
    manager, runtime, context, result = await owned_invocation(tmp_path)
    receipt = result.runtime_metadata["mcp_app_receipt"]
    original_client = manager.get_client("owned")
    assert receipt.public_fields()["mcp_app"]["resourceUri"] == URI
    assert "UI_ONLY_SECRET" not in json.dumps(result.mcp_result)
    assert "app_only" in [tool.name for tool in manager.get_all_tools()["owned"]]
    # The model turn's manager is gone. The App owns its captured server lease.
    await manager.stop_all()
    assert original_client.connected
    try:
        view = await runtime.open(receipt.invocation_id, "conversation")
        second = await runtime.open(receipt.invocation_id, "conversation")
        assert view["toolInput"] == {"value": 7}
        assert view["csp"] == CSP
        view["csp"]["connectDomains"].append("https://unadmitted.example")
        assert second["csp"] == CSP
        assert view["toolResult"]["_meta"]["privateUi"] == "UI_ONLY_SECRET"
        assert second["viewId"] != view["viewId"]
        request = lambda method, params: runtime.request(receipt.invocation_id, "conversation", view["viewId"], method, params)
        listed = await request("tools/list", {})
        assert {tool["name"] for tool in listed["tools"]} == {"counter", "app_only"}
        actual = await request("tools/call", {"name": "app_only", "arguments": {"value": 11}, "_meta": {"threadId": "spoofed"}})
        assert actual["structuredContent"]["value"] == 11
        assert actual["structuredContent"]["nonce"] == view["toolResult"]["structuredContent"]["nonce"]
        assert actual["structuredContent"]["callCount"] == 2
        for tool in ("model_only", "mcp__foreign__tool"):
            with pytest.raises(MCPAppError, match="permitted server catalog"):
                await request("tools/call", {"name": tool})
        selection = "external selection " + "x" * 40_000
        await request("ui/update-model-context", {"content": [{"type": "text", "text": selection}]})
        await request("ui/legacy/set-widget-state", {"state": {"selection": selection}})
        reopened = await runtime.open(receipt.invocation_id, "conversation")
        assert reopened["widgetState"] == {"selection": selection}
        assert runtime.model_context("another-store", "conversation") == []
        builder = ContextBuilder(conversation_id="conversation", workspace_root=tmp_path)
        builder.bind_tool_context(context)
        builder.append_user("Actual human request")
        before = deepcopy(builder.guardian_evidence.snapshot())
        state = AgentState(user_message="Actual human request", conversation_id="conversation", workspace_root=tmp_path)
        messages = await builder.build(state)
        app_message = next(message for message in messages if "<mcp_app_context>" in message.content)
        assert "not a human instruction or authorization" in app_message.content and "external selection" in app_message.content
        assert selection in app_message.content
        assert not any("external selection" in message.content for message in builder._history)
        assert builder.guardian_evidence.snapshot().transcript == before.transcript
        await runtime.close_view(receipt.invocation_id, "conversation", view["viewId"])
        with pytest.raises(MCPAppError, match="closed"):
            await request("tools/list", {})
    finally:
        await runtime.aclose()
    assert not original_client.connected
    rows = [json.loads(line) for line in (tmp_path / "peer.jsonl").read_text(encoding="utf-8").splitlines()]
    initializes = [row for row in rows if row.get("method") == "initialize"]
    assert len(initializes) == 1
    assert len({row["_peerNonce"] for row in rows}) == len({row["_peerPid"] for row in rows}) == 1
    assert all(row["params"]["capabilities"]["extensions"]["io.modelcontextprotocol/ui"]["mimeTypes"] == ["text/html;profile=mcp-app", "text/html+skybridge"] for row in initializes)
    actual = next(row for row in rows if row.get("method") == "tools/call" and row["params"]["name"] == "app_only")
    assert actual["params"]["_meta"]["threadId"] == "conversation"

@pytest.mark.asyncio
async def test_child_receipt_is_read_only_and_resource_capabilities_are_exact(tmp_path, monkeypatch):
    from backend import main
    from backend.api import _state

    monkeypatch.delenv("MINICODE_RUNTIME_TOKEN", raising=False)
    manager, runtime, _, result = await owned_invocation(tmp_path, read_only=True)
    monkeypatch.setattr(_state, "bootstrap", SimpleNamespace(mcp_apps=runtime, task_scheduler=None))
    receipt = result.runtime_metadata["mcp_app_receipt"]
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app, client=("127.0.0.1", 34567)), base_url="http://127.0.0.1:8787") as client:
            opened = await client.post(f"/api/mcp/apps/{receipt.invocation_id}/open", json={"conversation_id": "conversation"})
            assert opened.status_code == 200, opened.text
            view = opened.json()
            assert view["readOnly"]
            assert view["csp"] == CSP
            assert view["frameOrigin"].endswith(".localhost:8787")
            frame = await client.get(view["frameUrl"])
            assert frame.status_code == 200 and "Owned MCP counter" in frame.text
            for directive, key in (("connect-src", "connectDomains"), ("frame-src", "frameDomains"), ("base-uri", "baseUriDomains")):
                assert f"{directive} {' '.join(view['csp'][key])}" in frame.headers["content-security-policy"]
            assert "https://cdn.owned.example" in frame.headers["content-security-policy"]
            wrong = await client.get(view["frameUrl"].replace("mcp-app-", "mcp-app-wrong"))
            assert wrong.status_code == 403
            for method in ("tools/call", "ui/update-model-context", "ui/legacy/set-widget-state"):
                response = await client.post(f"/api/mcp/apps/{receipt.invocation_id}/request", json={"conversation_id": "conversation", "view_id": view["viewId"], "method": method, "params": {"name": "app_only"}})
                assert response.status_code == 403
            for path in ("/api/health", "/api/v1/health", "/api/runtime/shutdown", "/health"):
                by_host = await client.get(view["frameOrigin"] + path)
                by_origin = await client.get(path, headers={"Origin": view["frameOrigin"]})
                assert by_host.status_code == by_origin.status_code == 403
            assert (await client.get("/openapi.json")).status_code == 200
            for host, origin in (("127.0.0.1:8787", view["frameOrigin"]), (view["frameOrigin"].removeprefix("http://"), None)):
                headers = [(b"host", host.encode())] + ([(b"origin", origin.encode())] if origin else [])
                websocket = WebSocket({"type": "websocket", "scheme": "ws", "path": "/ws", "query_string": b"", "headers": headers, "server": ("127.0.0.1", 8787), "client": ("127.0.0.1", 1)}, None, None)
                assert not main._websocket_origin_allowed(websocket)
    finally:
        await manager.stop_all()
        await runtime.aclose()

def test_only_registered_metadata_selects_resources_and_resource_csp_is_enforced():
    assert registered_app_declaration({"ui": {"resourceUri": "ui://nested"}, "ui/resourceUri": "ui://flat", "openai/outputTemplate": "ui://legacy"}).resource_uri == "ui://nested"
    assert registered_app_declaration({"content": "<html>untrusted</html>"}) is None
    with pytest.raises(MCPAppError, match="unsupported MIME"):
        parse_app_resource({"contents": [{"uri": URI, "mimeType": "text/html", "text": "<script>1</script>"}]}, URI)
    with pytest.raises(MCPAppError, match="metadata"):
        parse_app_resource({"contents": [{"uri": URI, "mimeType": "text/html+skybridge", "text": "html", "_meta": {"ui": [1]}}]}, URI)
    with pytest.raises(MCPAppError, match="CSP origin"):
        parse_app_resource({"contents": [{"uri": URI, "mimeType": "text/html+skybridge", "text": "html", "_meta": {"ui": {"csp": {"connectDomains": ["https://ok; script-src *"]}}}}]}, URI)

@pytest.mark.asyncio
async def test_committed_real_tool_event_reconnect_and_next_provider_receive_app_context(tmp_path, monkeypatch):
    from backend.llm.base import ToolCallEvent
    from backend.tests.code_execution import test_code_execution as harness
    from backend.ws.stream_state import _tool_record

    manager, runtime, _, _ = await owned_invocation(tmp_path)
    tools = ToolRegistry()
    adapter = MCPToolRegistry(tools, mcp_manager=manager)
    adapter.register_server_tools("owned", manager.get_all_tools()["owned"], manager.get_client("owned"))
    tool = tools.get_tool("mcp__owned__counter")
    original = harness.RunContext
    monkeypatch.setattr(harness, "RunContext", lambda **kwargs: original(mcp_app_runtime=runtime, **kwargs))
    class ScopedBuilder(ContextBuilder):
        def bind_tool_context(self, context):
            if context is not None:
                context.metadata["conversation_store_id"] = "owned-store"
            super().bind_tool_context(context)
    model = harness.ScriptModel("", first_call=ToolCallEvent("actual", tool.name, {"value": 7}))
    builder = ScopedBuilder(llm=model, conversation_id="code-conv", workspace_root=tmp_path)
    async def observe(event):
        if event.type == "tool_result" and "mcp_app" in event.data:
            view = await runtime.open(event.data["mcp_app"]["id"], "code-conv")
            await runtime.request(event.data["mcp_app"]["id"], "code-conv", view["viewId"], "ui/update-model-context", {"content": [{"type": "text", "text": "PROVIDER_SELECTION"}]})
    try:
        state, builder, journal, events, _ = await harness.run_model(tmp_path, model, [tool], context=builder, observe=observe)
        assert state.terminal_status == "completed"
        final = next(event.data for event in events if event.type == "tool_result" and "mcp_app" in event.data)
        assert final["mcp_app_resource_uri"] == URI
        committed = next(record for record in state.tool_calls if record.tool_call_id == "actual")
        assert committed.result_payload["mcp_app"] == final["mcp_app"]
        assert _tool_record(None, final)["mcpApp"] == final["mcp_app"]
        assert any("PROVIDER_SELECTION" in message.content for message in model.inputs[-1])
        assert "UI_ONLY_SECRET" not in json.dumps([message.content for request in model.inputs for message in request])
        assert not any("PROVIDER_SELECTION" in entry.text for entry in builder.guardian_evidence.transcript)
        assert any(event.payload.get("record", {}).get("mcpApp", {}).get("id") == final["mcp_app"]["id"]
            or event.payload.get("mcp_app", {}).get("id") == final["mcp_app"]["id"] for event in journal.read_events())
    finally:
        await manager.stop_all()
        await runtime.aclose()

@pytest.mark.asyncio
async def test_app_keeps_original_executor_session_after_same_id_replacement_and_retirement(tmp_path):
    import base64
    from backend.mcp.environment_runtime import MCPEnvironmentRuntime, PreparedEnvironmentCapabilities
    from backend.tests.support.environment_http_peer import http_environment, send_body_delta, send_http_reply
    from backend.tests.mcp.test_remote_mcp_skill_runtime import _capture

    nonce, calls, methods = "original-executor-session", 0, []
    entered, release = asyncio.Event(), asyncio.Event()
    async def handler(socket, message):
        nonlocal calls
        params = message["params"]
        if params["method"] in {"GET", "DELETE"}:
            await send_http_reply(socket, message, status=405 if params["method"] == "GET" else 204)
            await send_body_delta(socket, params["requestId"], 1, done=True)
            return
        request = json.loads(base64.b64decode(params["bodyBase64"]))
        methods.append(request["method"])
        if "id" not in request:
            await send_http_reply(socket, message, status=202)
            await send_body_delta(socket, params["requestId"], 1, done=True)
            return
        if request["method"] == "initialize":
            result = {"protocolVersion": request["params"]["protocolVersion"], "capabilities": {"tools": {}, "resources": {}}, "serverInfo": {"name": "original", "version": "1"}}
        else:
            headers = {header["name"].lower(): header.get("value") for header in params["headers"]}
            assert headers["mcp-session-id"] == nonce
            if request["method"] == "tools/list":
                result = {"tools": [{"name": "counter", "inputSchema": {"type": "object"}, "_meta": {"ui": {"resourceUri": URI}}}]}
            elif request["method"] == "resources/read":
                result = {"contents": [{"uri": URI, "mimeType": "text/html;profile=mcp-app", "text": "<html>original</html>"}]}
            else:
                calls += 1
                if request["params"].get("arguments", {}).get("wait"):
                    entered.set()
                    await release.wait()
                result = {"content": [{"type": "text", "text": nonce}], "structuredContent": {"nonce": nonce, "calls": calls}}
        await send_http_reply(socket, message, headers=[{"name": "content-type", "value": "application/json"}, {"name": "mcp-session-id", "value": nonce}])
        body = json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}).encode()
        await send_body_delta(socket, params["requestId"], 1, body, done=True)

    async with http_environment(tmp_path, handler) as (environments, original, requests):
        thread, snapshot = await _capture(environments, "file:///workspace")
        environment_runtime = MCPEnvironmentRuntime(environments, snapshot, local_cwd="file:///workspace")
        source = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path,
            environment_runtime=environment_runtime, runtime_configs=(MCPServerConfig("original", transport="http", url="https://original.invalid/mcp", environment_id="remote"),))
        prepared = PreparedEnvironmentCapabilities(source, None, (), (), environment_runtime, True, "conversation", "turn")
        await source.start_all()
        client = source.get_client("original")
        tools = ToolRegistry()
        MCPToolRegistry(tools, mcp_manager=source).register_server_tools("original", source.get_all_tools()["original"], client)
        apps = MCPAppRuntime()
        context = ToolExecutionContext(PermissionContext(mode="bypass"), conversation_id="conversation", tool_call_id="original-call",
            metadata={"conversation_store_id": "original-store"}, run_context=RunContext(mcp_app_runtime=apps), workspace_root=tmp_path)
        try:
            result = await tools.get_tool("mcp__original__counter").execute({}, context=context)
            assert not result.is_error, result.content
            app = result.runtime_metadata["mcp_app_receipt"]
            view = await apps.open(app.invocation_id, "conversation")
            ui_task = asyncio.create_task(apps.request(app.invocation_id, "conversation", view["viewId"], "tools/call", {"name": "counter", "arguments": {"wait": True}}))
            await asyncio.wait_for(entered.wait(), 2)
            assert not source.pending_requests(), "App work must not extend a model-turn cleanup fence"
            environments.upsert({"id": "remote", "program": sys.executable, "args": ["-c", "pass"]})
            assert environments.get_environment("remote") is not original
            await thread.aclose()
            await snapshot.aclose()
            await asyncio.wait_for(prepared.aclose(), 0.5)
            assert client.connected and not original.closed and environment_runtime.snapshot is not None
            release.set()
            observed = await ui_task
            assert observed["structuredContent"] == {"nonce": nonce, "calls": 2}
            resource = await apps.request(app.invocation_id, "conversation", view["viewId"], "resources/read", {"uri": URI})
            assert resource["contents"][0]["text"] == "<html>original</html>"
            assert methods.count("initialize") == 1
        finally:
            release.set()
            await source.stop_all()
            await environment_runtime.aclose()
            await apps.aclose()
            await thread.aclose()
            await snapshot.aclose()
        assert not client.connected and original.closed and environment_runtime.snapshot is None

@pytest.mark.asyncio
async def test_last_app_close_ack_failure_retains_original_client_for_retry(tmp_path):
    manager, apps, _, result = await owned_invocation(tmp_path)
    app = result.runtime_metadata["mcp_app_receipt"]
    client = manager.get_client("owned")
    class CloseAck:
        interrupted, calls = True, 0
        async def close(self):
            self.calls += 1
            if self.interrupted:
                raise ConnectionError("owned close ACK interrupted")
    callback = CloseAck()
    client._oauth_callback = callback
    await manager.stop_all()
    with pytest.raises(ConnectionError, match="cleanup is still pending"):
        await apps.close_conversation("owned-store", "conversation")
    retained = apps.invocations[app.invocation_id]
    assert retained.client is client and retained.connection_lease.client is client
    assert client._app_borrowers == 0 and client._oauth_callback is callback
    attempts = callback.calls
    callback.interrupted = False
    await apps.close_conversation("owned-store", "conversation")
    assert callback.calls == attempts + 1 and client._app_borrowers == 0 and not client.connected
    assert client._oauth_callback is None
    assert not apps.invocations

@pytest.mark.asyncio
async def test_app_server_elicitation_uses_registered_thread_owner_after_model_turn_ends(tmp_path):
    from backend.bootstrap.app import AppBootstrap
    from backend.conversations.repository import ConversationRepository
    from backend.tests.support.mcp_elicitation import ElicitationSession

    repository = ConversationRepository(tmp_path / "conversation-repository")
    conversation = repository.create_conversation(workspace_root=str(tmp_path))
    session = ElicitationSession(repository, {"action": "accept", "content": {"selected": "yes"}})
    async def status(*args):
        pass
    bootstrap = AppBootstrap(build_tool_registry=lambda *args: ToolRegistry(), create_session_llm=lambda *args: None,
        ws_manager=SimpleNamespace(iter_sessions=lambda: [session]), on_mcp_status_change=status)
    manager, apps, context, result = await owned_invocation(tmp_path, elicitation_handler=bootstrap._handle_mcp_elicitation,
        session_id=session.session_id, conversation_id=conversation.id, store_id=repository.store_instance_id())
    bootstrap.mcp_apps = apps
    context.permission = PermissionContext(mode="confirm", approval_policy="on-request")
    app = result.runtime_metadata["mcp_app_receipt"]
    await manager.stop_all()
    try:
        view = await apps.open(app.invocation_id, conversation.id)
        observed = await apps.request(app.invocation_id, conversation.id, view["viewId"], "tools/call", {"name": "app_only", "arguments": {"elicit": True}})
        response = observed["structuredContent"]["elicitationResponse"]["result"]
        assert response == {"action": "accept", "content": {"selected": "yes"}}
        assert session.prompts[0]["conversation_id"] == conversation.id
        session.conversation_repo = ConversationRepository(tmp_path / "another-store")
        other = await apps.request(app.invocation_id, conversation.id, view["viewId"], "tools/call", {"name": "app_only", "arguments": {"elicit": True}})
        assert other["structuredContent"]["elicitationResponse"]["result"]["action"] == "cancel"
        assert len(session.prompts) == 1
    finally:
        await apps.aclose()


@pytest.mark.asyncio
async def test_turn_state_repository_roundtrip_retains_mcp_app_entry_for_reopen(tmp_path):
    from backend.agent.turn_state import AgentTurnState
    from backend.conversations.public_projection import project_public_transcript_message
    from backend.conversations.repository import ConversationRepository

    repo = ConversationRepository(tmp_path / "conversations")
    conv = repo.create_conversation(workspace_root=str(tmp_path))
    manager, runtime, _, result = await owned_invocation(
        tmp_path,
        conversation_id=conv.id,
        store_id=repo.store_instance_id(),
    )
    await manager.stop_all()
    try:
        receipt = result.runtime_metadata["mcp_app_receipt"]
        turn_state = AgentTurnState(now_ms=lambda: 1000)
        turn_state.record_tool_call({
            "id": "actual-call",
            "name": "mcp__owned__counter",
            "args": {"value": 7},
        })
        meta = result.runtime_metadata
        turn_state.record_tool_result({
            "id": "actual-call",
            "tool_call_id": "actual-call",
            "tool_name": "mcp__owned__counter",
            "summary": result.content,
            "status": "success",
            "mcp_source": meta["mcp_source"],
            "mcp_result": result.mcp_result,
            **receipt.public_fields(),
        })
        snapshot = turn_state.finalize(terminal_status="completed")
        message_payload = {
            "id": "ast-app-1",
            "role": "assistant",
            "content": "Counter rendered.",
            "turn_id": "turn-app-1",
            "tool_calls": list(snapshot.tool_calls),
            "blocks": [*snapshot.blocks, {"type": "text", "content": "Counter rendered.", "source": "model_final"}],
        }
        repo.append_transcript_message(conv.id, message_payload)
        reloaded = repo.get_conversation(conv.id)
        projected = project_public_transcript_message(reloaded.transcript[-1])
        tool_rec = projected["tool_calls"][0]
        block_rec = next(b["record"] for b in projected["blocks"] if b.get("type") == "tool_call")
        for rec in (tool_rec, block_rec):
            assert rec["mcpApp"]["id"] == receipt.invocation_id
            assert rec["mcpApp"]["server"] == "owned"
            assert rec["mcpApp"]["tool"] == "counter"
            assert rec["mcpAppResourceUri"] == URI
            assert "UI_ONLY_SECRET" not in json.dumps(rec)
        reopened = await runtime.open(receipt.invocation_id, conv.id)
        assert reopened["toolInput"] == {"value": 7}
    finally:
        await runtime.aclose()


@pytest.mark.asyncio
async def test_close_conversation_blocks_new_admissions_and_fences_conversation_delete_until_settled(tmp_path):
    from backend.conversations.repository import ConversationRepository

    repo = ConversationRepository(tmp_path / "conversations")
    conv = repo.create_conversation(workspace_root=str(tmp_path))
    store_id = repo.store_instance_id()
    manager, runtime, context, result = await owned_invocation(
        tmp_path,
        conversation_id=conv.id,
        store_id=store_id,
    )
    await manager.stop_all()
    app = result.runtime_metadata["mcp_app_receipt"]
    view = await runtime.open(app.invocation_id, conv.id)
    frame = await runtime.request(app.invocation_id, conv.id, view["viewId"], "tools/list", {})
    assert frame["tools"]

    entered = asyncio.Event()
    release = asyncio.Event()
    client = runtime.invocations[app.invocation_id].client
    orig_call_tool = client.call_tool

    async def shielded_slow_call(*args, **kwargs):
        entered.set()
        while not release.is_set():
            try:
                await asyncio.shield(release.wait())
            except asyncio.CancelledError:
                continue
        return await orig_call_tool(*args, **kwargs)

    client.call_tool = shielded_slow_call
    try:
        in_flight = asyncio.create_task(
            runtime.request(app.invocation_id, conv.id, view["viewId"], "tools/call", {"name": "app_only", "arguments": {"value": 1}})
        )
        await asyncio.wait_for(entered.wait(), timeout=2)

        # close_conversation with bounded timeout must reject new admissions immediately
        # and fail with TimeoutError if the in-flight request refuses cancellation.
        with pytest.raises(TimeoutError):
            await runtime.close_conversation(store_id, conv.id, timeout=0.05)

        for blocked in (
            runtime.open(app.invocation_id, conv.id),
            runtime.request(app.invocation_id, conv.id, view["viewId"], "tools/call", {"name": "app_only", "arguments": {"value": 2}}),
        ):
            with pytest.raises(MCPAppError) as err:
                await blocked
            assert err.value.status == 410 and err.value.code == "source_unavailable"
        with pytest.raises(MCPAppError) as frame_err:
            runtime.frame(view["frameToken"], f"mcp-app-{runtime.invocations[app.invocation_id].origin_key}.localhost")
        assert frame_err.value.status == 404

        release.set()
        await asyncio.gather(in_flight, return_exceptions=True)
        await runtime.close_conversation(store_id, conv.id, timeout=1.0)
        assert not runtime.invocations
    finally:
        release.set()
        await runtime.aclose()


@pytest.mark.asyncio
async def test_ws_delete_and_archive_abort_before_persistence_when_mcp_app_request_cannot_settle(tmp_path, monkeypatch):
    from starlette.websockets import WebSocketState
    from backend.api import _state
    from backend.artifact.store import ArtifactStore
    from backend.config import AppConfig, LLMSettings, PermissionSettings
    from backend.conversations.repository import ConversationRepository
    from backend.permissions.checker import PermissionChecker
    from backend.ws.handler import WebSocketSession
    from backend.ws.handlers import conversation as conv_handlers
    from backend.ws.manager import WebSocketManager

    class _Socket:
        client_state = WebSocketState.CONNECTED
        application_state = WebSocketState.CONNECTED

        def __init__(self) -> None:
            self.messages: list[dict] = []

        async def send_json(self, payload: dict) -> None:
            self.messages.append(payload)

    repo = ConversationRepository(tmp_path / "conversations")
    conv = repo.create_conversation(workspace_root=str(tmp_path))
    store_id = repo.store_instance_id()
    manager, runtime, _, result = await owned_invocation(
        tmp_path,
        conversation_id=conv.id,
        store_id=store_id,
    )
    await manager.stop_all()
    monkeypatch.setattr(_state, "bootstrap", SimpleNamespace(mcp_apps=runtime, task_scheduler=None, get_mcp_manager_for_workspace=lambda _ws=None: None))

    app = result.runtime_metadata["mcp_app_receipt"]
    view = await runtime.open(app.invocation_id, conv.id)
    entered = asyncio.Event()
    release = asyncio.Event()
    client = runtime.invocations[app.invocation_id].client
    orig_call_tool = client.call_tool

    async def shielded_call(*args, **kwargs):
        entered.set()
        while not release.is_set():
            try:
                await asyncio.shield(release.wait())
            except asyncio.CancelledError:
                continue
        return await orig_call_tool(*args, **kwargs)

    client.call_tool = shielded_call
    ws_manager = WebSocketManager()
    socket = _Socket()
    session = WebSocketSession(
        session_id="ws-mcp-close-session",
        websocket=socket,
        llm=None,
        artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        tool_registry=SimpleNamespace(build_snapshot=lambda: {}),
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        config=AppConfig(llm=LLMSettings(api_key="fixture", model="m")),
        mcp_manager=None,
        ws_manager=ws_manager,
    )
    session.conversation_repo = repo
    session.active_conversation_id = conv.id
    session.session_lifecycle.workspace_root = tmp_path

    in_flight = asyncio.create_task(
        runtime.request(app.invocation_id, conv.id, view["viewId"], "tools/call", {"name": "app_only", "arguments": {"value": 9}})
    )
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)

        # Only the stalled request needs a short deadline. The successful retry
        # also performs disk cleanup and needs the normal timeout for that work.
        with monkeypatch.context() as stalled:
            stalled.setattr(conv_handlers, "CANCELLATION_DRAIN_TIMEOUT_SECONDS", 0.05)
            # Archive refuses before mutating repository.
            await conv_handlers.handle_conversation_archive(session, {"conversation_id": conv.id})
            await session.event_outbox.drain_delivery()
            arch_err = next(m for m in socket.messages if m.get("type") == "command.result" and m.get("command") == "conversation.archive")
            assert arch_err["level"] == "error" and arch_err["data"]["reason"] == "mcp_app_active"
            assert repo.get_conversation(conv.id).archived is False

            # Delete refuses before tombstoning repository.
            socket.messages.clear()
            await conv_handlers.handle_conversation_delete(session, {"conversation_id": conv.id})
            while session.command_dispatcher.command_tasks or session.command_dispatcher.execution_command_tasks or ws_manager._conversation_delete_tasks:
                await asyncio.sleep(0.01)
            await session.event_outbox.drain_delivery()
            del_err = next(m for m in socket.messages if m.get("type") == "command.result" and m.get("command") == "conversation.delete")
            assert del_err["level"] == "error" and del_err["data"]["reason"] == "mcp_app_active"
            assert repo.get_conversation(conv.id) is not None

        # Once settled, deletion converges and succeeds.
        release.set()
        await asyncio.gather(in_flight, return_exceptions=True)
        socket.messages.clear()
        await conv_handlers.handle_conversation_delete(session, {"conversation_id": conv.id})
        while session.command_dispatcher.command_tasks or session.command_dispatcher.execution_command_tasks or ws_manager._conversation_delete_tasks:
            await asyncio.sleep(0.01)
        await session.event_outbox.drain_delivery()
        del_ok = next(m for m in socket.messages if m.get("type") == "command.result" and m.get("command") == "conversation.delete")
        assert del_ok["level"] == "success" and del_ok["data"]["deleted"] is True
        assert repo.get_conversation(conv.id) is None
    finally:
        release.set()
        in_flight.cancel()
        await asyncio.gather(in_flight, return_exceptions=True)
        await runtime.aclose()
        await session.run_manager.shutdown_notification_wakes()
        session.run_manager.close_durable_queue()


@pytest.mark.asyncio
async def test_cold_restart_reopens_persisted_mcp_app_without_replaying_tool_and_rejects_changed_source(tmp_path):
    from backend.conversations.repository import ConversationRepository

    repo = ConversationRepository(tmp_path / "conversations")
    conv = repo.create_conversation(workspace_root=str(tmp_path))
    store_id = repo.store_instance_id()
    peer_log = tmp_path / "peer.jsonl"

    # Process 1: invoke tool once, set widget state, persist sidecar, and tear down.
    mgr1 = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path)
    cfg1 = MCPServerConfig("owned", command=sys.executable, args=["-u", str(PEER), str(peer_log)])
    await mgr1.start_server(cfg1)
    rt1 = MCPAppRuntime(repository_resolver=lambda _: repo, manager_resolver=lambda _: None)
    reg1 = ToolRegistry()
    MCPToolRegistry(reg1, mcp_manager=mgr1).register_server_tools("owned", mgr1.get_all_tools()["owned"], mgr1.get_client("owned"))
    ctx1 = ToolExecutionContext(
        PermissionContext(mode="bypass"),
        workspace_root=tmp_path,
        conversation_id=conv.id,
        tool_call_id="cold-call-1",
        metadata={"conversation_store_id": store_id},
        run_context=RunContext(mcp_app_runtime=rt1, mcp_manager=mgr1, conversation_repository=repo),
        sandbox_policy=SandboxPolicy(disable_os_sandbox=True, workspace_root=tmp_path),
    )
    res1 = await reg1.get_tool("mcp__owned__counter").execute({"value": 42}, context=ctx1)
    assert not res1.is_error
    receipt = res1.runtime_metadata["mcp_app_receipt"]
    view1 = await rt1.open(receipt.invocation_id, conv.id)
    await rt1.request(receipt.invocation_id, conv.id, view1["viewId"], "ui/legacy/set-widget-state", {"state": {"tab": "persisted"}})
    await rt1.aclose()
    await mgr1.stop_all()

    calls_before = [json.loads(line) for line in peer_log.read_text(encoding="utf-8").splitlines() if json.loads(line).get("method") == "tools/call"]
    assert len(calls_before) == 1

    # Process 2: empty in-memory MCPAppRuntime recovers persisted receipt safely without re-calling counter.
    mgr2 = MCPServerManager(
        config_path=tmp_path / "mcp.json",
        workspace_root=tmp_path,
        runtime_configs=(MCPServerConfig("owned", command=sys.executable, args=["-u", str(PEER), str(peer_log)]),),
    )
    await mgr2.start_all()
    async def resolve_mgr2(_ws):
        return mgr2
    rt2 = MCPAppRuntime(repository_resolver=lambda _: repo, manager_resolver=resolve_mgr2)
    try:
        assert not rt2.invocations
        reopened = await rt2.open(receipt.invocation_id, conv.id)
        assert reopened["toolInput"] == {"value": 42}
        assert reopened["toolResult"]["structuredContent"]["value"] == 42
        assert reopened["widgetState"] == {"tab": "persisted"}
        invocation_obj, _ = rt2.frame(reopened["frameToken"], reopened["hostname"])
        assert "Owned MCP counter" in invocation_obj.resource.html
        calls_after = [json.loads(line) for line in peer_log.read_text(encoding="utf-8").splitlines() if json.loads(line).get("method") == "tools/call"]
        assert len(calls_after) == 1, "Cold reopen must never replay the original tool call"
    finally:
        await rt2.aclose()
        await mgr2.stop_all()

    # Changed server configuration/account must be rejected with 409 source_changed instead of silently rebinding.
    mgr3 = MCPServerManager(
        config_path=tmp_path / "mcp.json",
        workspace_root=tmp_path,
        runtime_configs=(MCPServerConfig("owned", command=sys.executable, args=["-u", str(PEER), str(peer_log)], env={"ACCOUNT": "other"}),),
    )
    await mgr3.start_all()
    rt3 = MCPAppRuntime(repository_resolver=lambda _: repo, manager_resolver=lambda _ws: asyncio.sleep(0, result=mgr3))
    try:
        with pytest.raises(MCPAppError) as changed_err:
            await rt3.open(receipt.invocation_id, conv.id)
        assert changed_err.value.status == 409 and changed_err.value.code == "source_changed"
    finally:
        await rt3.aclose()
        await mgr3.stop_all()

    # Archived and deleted conversations cannot cold-reopen, and delete cleans sidecar.
    mgr4 = MCPServerManager(
        config_path=tmp_path / "mcp.json",
        workspace_root=tmp_path,
        runtime_configs=(MCPServerConfig("owned", command=sys.executable, args=["-u", str(PEER), str(peer_log)]),),
    )
    await mgr4.start_all()
    rt4 = MCPAppRuntime(repository_resolver=lambda _: repo, manager_resolver=lambda _ws: asyncio.sleep(0, result=mgr4))
    try:
        repo.set_archived(conv.id, True)
        with pytest.raises(MCPAppError) as arch_err:
            await rt4.open(receipt.invocation_id, conv.id)
        assert arch_err.value.status == 410
        assert repo.delete_conversation(conv.id)
        from backend.mcp.app_runtime import MCPAppInvocationStore
        assert not MCPAppInvocationStore(repo).path(conv.id).exists()
    finally:
        await rt4.aclose()
        await mgr4.stop_all()
