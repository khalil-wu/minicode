"""Registered native CUA calls through the real SDK, Node and browser broker.

Only the desktop HTTP boundary is controlled. These checks verify ownership
and durable projection; native window and rendered-page acceptance is separate.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import replace
import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent.code_execution_store import CodeExecutionStore
from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import tool_result_journal_payload
from backend.agent.final_tool_request import FinalExecutableToolRequest
from backend.agent.state import AgentState
from backend.agent.tool_events import tool_call_pending_event, tool_call_start_event
from backend.agent.tool_execution import store_result
from backend.agent.turn_state import AgentTurnState
from backend.conversations.repository import ConversationRepository
from backend.llm.base import ToolCallEvent, ToolCallStartEvent
from backend.mcp.cua_repl import SOURCE_PREFIX
from backend.mcp.manager import MCPServerConfig, MCPServerManager, ServerStatus
from backend.mcp.registry import MCPToolProxy, MCPToolRegistry
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tests.browser.test_cua_browser_runtime_contract import _joint_runtime, _PNG
from backend.tools.registry import ToolRegistry


@asynccontextmanager
async def _registered_runtime(tmp_path, monkeypatch):
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        config = MCPServerConfig("cua_repl", command=runtime.client._command,
            args=list(runtime.client._args), env=dict(runtime.client._env),
            source=SOURCE_PREFIX + "registered-native-fixture",
            plugin_id="computer-use@registered-fixture", plugin_server_name="cua_repl")
        manager = MCPServerManager(config_path=tmp_path / "mcp.json",
            workspace_root=tmp_path, runtime_configs=(config,))
        state = await manager._prepare_state(config)
        state.client, state.status = runtime.client, ServerStatus.CONNECTED
        state.tools = await runtime.client.list_tools()
        registry = ToolRegistry()
        mcp_registry = MCPToolRegistry(registry, mcp_manager=manager)
        mcp_registry.register_server_tools("cua_repl", state.tools, runtime.client)
        proxy = registry.get_tool("mcp__cua_repl__js")
        assert isinstance(proxy, MCPToolProxy)
        assert proxy.third_party and proxy._approval_config.source == config.source
        runtime.run.code_store = CodeExecutionStore()
        runtime.run.mcp_manager = manager

        async def submit(code, *, call_id="registered-call", title="检查当前网页", arguments=None):
            args = arguments if arguments is not None else {"code": code, "title": title}
            context = ToolExecutionContext(permission=PermissionContext(mode="bypass"),
                workspace_root=tmp_path, conversation_id="registered-thread",
                session_id="registered-session", turn_id="registered-turn", tool_call_id=call_id,
                metadata={"window_instance_id": "registered-window", "turn_id": "stale-metadata-turn"},
                window_binding_token="registered-binding", run_context=runtime.run,
                turn_environment=runtime.attachment, pending_cleanup_tasks=runtime.run.lifecycle_cleanup_tasks)
            prepared = await proxy.prepare_for_execution(context)
            call = ToolCallEvent(id=call_id, name=prepared.name, arguments=args)
            final = replace(FinalExecutableToolRequest.freeze(call, policy_identity=prepared.policy_identity),
                prepared_tool=prepared)
            call._final_tool_request = final
            context = replace(context, final_tool_request=final, authorization_digest=final.digest,
                authorization_policy_identity=final.policy_identity)
            pending = tool_call_pending_event(ToolCallStartEvent(id=call.id, name=call.name),
                started_at=1000, iteration_id="registered-iteration", tool_registry=registry)
            started = tool_call_start_event(call, started_epoch=1, iteration_id="registered-iteration",
                turn_id=context.turn_id, tool_registry=registry)
            task = asyncio.create_task(prepared.execute(final.argument_values(), context=context))
            runtime.tasks.append(task)
            return SimpleNamespace(task=task, context=context, call=call, prepared=prepared,
                pending=pending, started=started, code=code)

        yield SimpleNamespace(runtime=runtime, registry=registry, proxy=proxy, submit=submit)


def _persist_call(tmp_path, invocation, result):
    builder = ContextBuilder()
    builder.append_assistant_tool_calls([invocation.call])
    state = AgentState(user_message="检查网页并保留原始结果")
    turn = AgentTurnState(now_ms=lambda: 1000)
    turn.record_tool_call(invocation.started.data)
    event = store_result(invocation.call, result, builder, state,
        turn_id=invocation.context.turn_id, iteration_id="registered-iteration",
        tool_ctx=invocation.context)
    turn.record_tool_result(event.data)
    snapshot = turn.finalize(terminal_status="completed" if not result.is_error else "failed")
    repository = ConversationRepository(base_dir=tmp_path / "conversations")
    conversation = repository.create_conversation(title="Registered native CUA")
    conversation.transcript.append({"id": "registered-assistant", "role": "assistant",
        "content": snapshot.content, "terminal_status": "completed" if not result.is_error else "failed",
        "blocks": snapshot.blocks, "tool_calls": snapshot.tool_calls})
    repository.save_conversation(conversation)
    cold = ConversationRepository(base_dir=tmp_path / "conversations").get_conversation(conversation.id)
    return event, snapshot, cold


@pytest.mark.asyncio
async def test_registered_browser_call_returns_one_typed_image_owner_and_survives_cold_replay(tmp_path, monkeypatch):
    async with _registered_runtime(tmp_path, monkeypatch) as chain:
        code = "var tab=await cua.getTab('tab-one',{browser:'iab'});var image=await tab.screenshot();nodeRepl.write(JSON.stringify({id:image.target.id,width:image.width,height:image.height}))"
        invocation = await chain.submit(code)
        result = await asyncio.wait_for(invocation.task, 5)
        assert not result.is_error, result.content
        expected = {"server": "cua_repl", "tool": "js", "plugin_id": "computer-use@registered-fixture",
            "result_meta": {"codex/toolSurface": {"kind": "browserUse", "backend": "iab"}}}
        assert invocation.pending.data["mcp_source"] == {**expected, "result_meta": {}}
        assert invocation.started.data["mcp_source"] == {**expected, "result_meta": {}}
        assert result.runtime_metadata["mcp_source"] == expected
        image = {"type": "image", "data": _PNG, "mimeType": "image/png"}
        assert [block for block in result.mcp_result["content"] if block["type"] == "image"] == [image]
        assert result.images == [{"media_type": "image/png", "data": _PNG}]
        assert "_meta" not in result.mcp_result
        calls = chain.runtime.wire.sent_code(code)
        assert len(calls) == 1
        assert calls[0]["params"]["_meta"]["x-codex-turn-metadata"]["turn_id"] == "registered-turn"
        assert calls[0]["params"]["_meta"]["x-codex-turn-metadata"]["session_id"] == "registered-thread"
        assert not chain.runtime.client._session._request_owners
        event, snapshot, cold = _persist_call(tmp_path, invocation, result)
        assert event.data["mcp_source"] == expected
        assert tool_result_journal_payload(event.data, tool_name=invocation.call.name)["mcp_source"] == expected
        for records in (snapshot.tool_calls, cold.transcript[0]["tool_calls"]):
            assert len(records) == 1
            assert records[0]["mcpSource"] == expected
            assert records[0]["mcpResult"] == result.mcp_result
            assert records[0]["args"]["title"] == "检查当前网页"
        assert len(snapshot.blocks) == len(cold.transcript[0]["blocks"]) == 1
        evidence = os.environ.get("MINICODE_REGISTERED_CUA_EVIDENCE")
        if evidence:
            path = Path(evidence)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps({"pending": invocation.pending.data, "started": invocation.started.data,
                "result": event.data, "live": snapshot.tool_calls, "cold": cold.transcript[0]},
                ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


@pytest.mark.asyncio
async def test_registered_syntax_error_keeps_one_actual_mcp_record_without_browser_surface(tmp_path, monkeypatch):
    async with _registered_runtime(tmp_path, monkeypatch) as chain:
        invocation = await chain.submit("var broken = '\n';", title="检查网页脚本")
        result = await asyncio.wait_for(invocation.task, 5)
        assert result.is_error and "SyntaxError" in result.content
        assert result.runtime_metadata["mcp_source"]["result_meta"] == {}
        assert not chain.runtime.desktop.operations
        event, snapshot, cold = _persist_call(tmp_path, invocation, result)
        assert len(snapshot.tool_calls) == len(cold.transcript[0]["tool_calls"]) == 1
        assert snapshot.tool_calls[0]["status"] == "failed"
        assert cold.transcript[0]["tool_calls"][0]["mcpResult"] == result.mcp_result
        assert event.data["mcp_source"]["server"] == "cua_repl"
        assert not chain.runtime.client._session._request_owners


@pytest.mark.asyncio
async def test_registered_cancellation_retains_real_cleanup_and_gates_following_call(tmp_path, monkeypatch):
    async with _registered_runtime(tmp_path, monkeypatch) as chain:
        runtime = chain.runtime
        runtime.desktop.blocked_actions.add("evaluate")
        invocation = await chain.submit("var tab=await cua.getTab('tab-one',{browser:'iab'});await tab.evaluate({expression:'owned operation'})")
        operation = await runtime.desktop.command("evaluate", "tab-one")
        host = await runtime.wire.until("stdout", lambda frame: frame.get("method") == "minicode/cua/host_request"
            and frame["params"]["method"] == "execute" and frame["params"]["params"].get("action") == "evaluate")
        broker = runtime.client._session._request_owners[host["params"]["relatedRequestId"]]["_cua_browser_invocation"]
        assert broker.prepared_tool is invocation.prepared
        assert broker.final_request is invocation.context.final_tool_request
        invocation.task.cancel()
        await asyncio.wait_for(operation.cancel_entered.wait(), 3)
        following = await chain.submit("nodeRepl.write('following registered call')", call_id="following-registered-call")
        operation.cancel_release.set()
        assert (await runtime.wire.host_response(host["id"]))["error"]["code"] == -32800
        await asyncio.wait_for(operation.wait_entered.wait(), 3)
        assert not runtime.wire.sent_code(following.code)
        assert not invocation.task.done()
        operation.wait_release.set()
        with pytest.raises(asyncio.CancelledError) as cancelled:
            await invocation.task
        assert cancelled.value.cleanup_receipt["completed"]
        assert cancelled.value.cleanup_receipt["pending"] == 0
        assert not (await asyncio.wait_for(following.task, 3)).is_error
        assert not runtime.client._session._request_owners


@pytest.mark.asyncio
async def test_registered_observer_failure_has_no_accepted_identity_and_prevents_next_execution(tmp_path, monkeypatch):
    async with _registered_runtime(tmp_path, monkeypatch) as chain:
        runtime = chain.runtime
        runtime.desktop.pending_actions.add("get_dom")
        invocation = await chain.submit("await cua.getTab('tab-one',{browser:'iab'})")
        operation = await runtime.desktop.command("get_dom", "tab-one")
        await asyncio.wait_for(operation.wait_entered.wait(), 3)
        operation.fail_observation = True
        runtime.expect_unconfirmed = True
        operation.wait_release.set()
        result = await asyncio.wait_for(invocation.task, 5)
        assert result.is_error and result.cleanup_receipt["pending"] == 1
        assert "mcp_accepted_result_identity" not in result.runtime_metadata
        assert result.mcp_result is None
        following = await chain.submit("nodeRepl.write('must wait for original cleanup')", call_id="blocked-registered-call")
        next_result = await asyncio.wait_for(following.task, 5)
        assert next_result.is_error
        assert not runtime.wire.sent_code(following.code)
        assert "mcp_accepted_result_identity" not in next_result.runtime_metadata
        assert not runtime.client._session._request_owners
