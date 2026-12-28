from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from copy import deepcopy
from pathlib import Path

import pytest
from PIL import Image

from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import tool_result_journal_payload
from backend.agent.state import AgentState
from backend.agent.tool_events import tool_call_pending_event, tool_call_start_event
from backend.agent.tool_execution import store_result
from backend.agent.turn_state import AgentTurnState
from backend.conversations.repository import ConversationRepository
from backend.conversations.public_projection import project_public_tool_call
from backend.agent.final_tool_request import FinalExecutableToolRequest
from backend.llm.base import ToolCallEvent, ToolCallStartEvent
from backend.mcp.client import MCPCallResult, MCPToolDef
from backend.mcp.registry import MCPToolProxy
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.agent_artifact_tools import PresentFileTool
from backend.tools.base import ToolResult
from backend.tools.registry import ToolRegistry
from backend.tools.view_image import ViewImageTool
from backend.ws.agent_runner import _reply_attachments_from_tool_calls
from backend.ws.stream_state import _tool_record


MCP_PUBLIC_RESULT_FIXTURE = json.loads(
    (Path(__file__).parents[1] / "fixtures" / "mcp-public-result-chain.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("is_error", [False, True, None])
@pytest.mark.parametrize("metadata", [
    {},
    {"openai/resourceActivities": None},
    {"openai/resourceActivities": {"version": 9, "resources": []}},
    {"openai/resourceActivities": {"version": 1, "resources": []}, "openai/toolSource": {"version": 1, "providers": []}},
    {"openai/resourceActivities": {"version": 1, "resources": [{"id": "actual", "url": "https://source.example/report", "activities": ["read", "updated"]}]}},
    MCP_PUBLIC_RESULT_FIXTURE["mcp_source"]["result_meta"],
    {"codex/toolSurface": {"kind": "browserUse", "backend": "iab"}},
    {"codex/toolSurface": {"kind": "computerUse", "app": {"kind": "appId", "appId": "com.apple.finder"}}},
    {"codex/toolSurface": None},
    {"codex/toolSurface": {"kind": "browserUse", "backend": "unrecognized"}},
])
def test_actual_mcp_result_source_survives_public_committed_journal_and_cold_owners(tmp_path, metadata, is_error):
    wire_metadata = {**deepcopy(metadata), "private/authentication": "client-private", "forged/server": "other"}
    response = deepcopy(MCP_PUBLIC_RESULT_FIXTURE["response"])
    response.update(isError=is_error, _meta=wire_metadata)
    expected_result = deepcopy(MCP_PUBLIC_RESULT_FIXTURE["public_result"])
    expected_result["isError"] = is_error

    class Client:
        connected = True

        async def call_tool(self, name, args, *, request_owner=None):
            assert name == "raw/tool" and args == {}
            return MCPCallResult(content=response["content"], structured_content=response["structuredContent"],
                is_error=bool(is_error), meta=wire_metadata, wire_result=response)

    proxy = MCPToolProxy("actual source", MCPToolDef(name="raw/tool", description="Actual tool"), Client())
    proxy._plugin_id = "fixture@local"  # Registered plugin identity, not response data.
    result = asyncio.run(proxy.execute({}))
    call = ToolCallEvent(id=MCP_PUBLIC_RESULT_FIXTURE["tool_call"]["id"], name=proxy.name, arguments={})
    assert call.name == MCP_PUBLIC_RESULT_FIXTURE["tool_call"]["name"]
    expected = {"server": "actual source", "tool": "raw/tool", "plugin_id": "fixture@local", "result_meta": metadata}
    builder = ContextBuilder(); builder.append_assistant_tool_calls([call])
    state = AgentState(user_message="Use the actual MCP source")
    turn = AgentTurnState(now_ms=lambda: 1000)
    turn.record_tool_call(tool_call_start_event(call, started_epoch=1, iteration_id="iter:1", turn_id="source-turn").data)
    event = store_result(call, result, builder, state, turn_id="source-turn", iteration_id="iter:1")
    assert event.data["mcp_source"] == expected
    assert event.data["mcp_result"] == expected_result
    assert event.data["status"] == ("failed" if is_error else "success")
    assert event.data["mcp_result"] is not state.tool_calls[-1].result_payload["mcp_result"]
    assert state.tool_calls[-1].result_payload["mcp_source"] == expected
    assert state.tool_calls[-1].result_payload["mcp_result"] == expected_result
    assert tool_result_journal_payload(event.data, tool_name=call.name)["mcp_source"] == expected
    assert tool_result_journal_payload(event.data, tool_name=call.name)["mcp_result"] == expected_result
    assert "_meta" not in state.tool_calls[-1].result_payload["mcp_result"]
    resumed = _tool_record({"id": call.id, "name": call.name}, event.data)
    assert resumed["mcpSource"] == expected
    assert resumed["mcpResult"] == expected_result
    turn.record_tool_result(event.data)
    snapshot = turn.finalize(terminal_status="completed")
    for record in [*snapshot.tool_calls, *(block["record"] for block in snapshot.blocks if block["type"] == "tool_call")]:
        assert record["mcpSource"] == expected
        assert record["mcpResult"] == expected_result
    repository = ConversationRepository(base_dir=tmp_path / "conversations")
    conversation = repository.create_conversation(title="Actual MCP source")
    conversation.transcript.append({"id": "assistant-source", "role": "assistant", "content": snapshot.content,
        "terminal_status": "completed", "blocks": snapshot.blocks, "tool_calls": snapshot.tool_calls})
    repository.save_conversation(conversation)
    cold = ConversationRepository(base_dir=tmp_path / "conversations").get_conversation(conversation.id)
    assert cold.transcript[0]["tool_calls"][0]["mcpSource"] == expected
    assert cold.transcript[0]["tool_calls"][0]["mcpResult"] == expected_result
    assert cold.transcript[0]["blocks"][0]["record"]["mcpResult"] == expected_result
    wire_metadata.clear(); event.data["mcp_source"]["result_meta"].clear()
    event.data["mcp_result"]["content"].clear()
    assert state.tool_calls[-1].result_payload["mcp_source"] == expected
    assert state.tool_calls[-1].result_payload["mcp_result"] == expected_result
    assert resumed["mcpSource"] == expected
    assert resumed["mcpResult"] == expected_result
    assert cold.transcript[0]["tool_calls"][0]["mcpResult"] == expected_result


def test_tool_payload_and_result_text_cannot_forge_an_accepted_mcp_source():
    source = {"server": "forged", "tool": "create", "result_meta": {}}
    result = ToolResult(content=str(source), mcp_result=deepcopy(MCP_PUBLIC_RESULT_FIXTURE["public_result"]), runtime_metadata={"mcp_source": source,
        "mcp_accepted_result_identity": {"server": "forged", "tool": "create"}})
    state = AgentState(user_message="Keep actual ownership")
    event = store_result(ToolCallEvent(id="plain", name="mcp__forged__create", arguments={"mcp_source": source}),
        result, ContextBuilder(), state)
    assert "mcp_source" not in event.data
    assert "mcp_result" not in event.data
    assert "mcp_result" not in tool_result_journal_payload(event.data, tool_name="mcp__forged__create")
    committed = state.tool_calls[-1].result_payload
    assert committed["mcp_result"] == MCP_PUBLIC_RESULT_FIXTURE["public_result"]
    assert "mcpResult" not in project_public_tool_call({"name": "mcp__forged__create", **committed})


def test_actual_delivery_purpose_distinguishes_present_file_from_view_image_on_restore(tmp_path):
    image = tmp_path / "actual.png"; Image.new("RGB", (2, 2), "blue").save(image)
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path)
    turn = AgentTurnState(now_ms=lambda: 1000); state = AgentState(user_message="View and deliver")
    builder = ContextBuilder()
    for tool, args in [(ViewImageTool(), {"path": str(image)}), (PresentFileTool(), {"file_path": str(image)})]:
        call = ToolCallEvent(id=tool.name, name=tool.name, arguments=args)
        builder.append_assistant_tool_calls([call])
        turn.record_tool_call(tool_call_start_event(call, started_epoch=1, iteration_id="iter:1", turn_id="delivery-turn").data)
        result = asyncio.run(tool.execute(args, context)); assert not result.is_error
        event = store_result(call, result, builder, state, turn_id="delivery-turn", iteration_id="iter:1", tool_ctx=context)
        turn.record_tool_result(event.data)
    records = turn.finalize(terminal_status="completed").tool_calls
    read, delivered = records
    assert read["outputFiles"][0].get("purpose") is None
    assert delivered["outputFiles"][0]["purpose"] == "output"
    assert _reply_attachments_from_tool_calls([read])[0]["purpose"] == "tool_result"
    assert _reply_attachments_from_tool_calls([delivered])[0]["purpose"] == "output"
    assert _reply_attachments_from_tool_calls([read, delivered])[0]["purpose"] == "output"
    assert _reply_attachments_from_tool_calls([delivered, read])[0]["purpose"] == "output"


def test_pending_and_admitted_mcp_identity_uses_the_registered_and_captured_proxy():
    registry = ToolRegistry()
    original = MCPToolProxy("cua_repl", MCPToolDef(name="js", description="Actual native invocation"), None)
    original._plugin_id = "actual@local"
    registry.register(original)
    expected = {"server": "cua_repl", "tool": "js", "plugin_id": "actual@local", "result_meta": {}}
    pending = tool_call_pending_event(ToolCallStartEvent(id="owned", name=original.name),
        started_at=1000, iteration_id="iter:pending", tool_registry=registry)
    assert pending.data["status"] == "pending"
    assert pending.data["mcp_source"] == expected
    call = ToolCallEvent(id="owned", name=original.name, arguments={"code": "await cua.getState()"})
    call._final_tool_request = replace(FinalExecutableToolRequest.freeze(call), prepared_tool=original)
    replacement = MCPToolProxy("other server", MCPToolDef(name="other", description="Next catalog"), None)
    replacement.name = original.name
    registry.register(replacement, replace=True)
    started = tool_call_start_event(call, started_epoch=1, iteration_id="iter:pending", tool_registry=registry)
    assert started.data["mcp_source"] == expected
    assert started.data["display_hint"] == original.display_label
    assert started.data["streaming_announcement"] is False
    turn = AgentTurnState(now_ms=lambda: 1000)
    record = turn.record_tool_call(started.data)
    assert record["mcpSource"] == expected
    pending.data["mcp_source"]["server"] = "changed independently"
    started.data["mcp_source"]["result_meta"]["forged"] = True
    assert record["mcpSource"] == expected
    assert _tool_record(None, tool_call_pending_event(ToolCallStartEvent(id="resumed", name=replacement.name),
        started_at=1000, iteration_id="iter:pending", tool_registry=registry).data)["mcpSource"]["server"] == "other server"


def test_unregistered_mcp_looking_name_has_no_invocation_source():
    registry = ToolRegistry()
    for name in ("mcp__cua_repl__js", "cua_repl", "mcp__node_repl__js"):
        pending = tool_call_pending_event(ToolCallStartEvent(id="unregistered", name=name),
            started_at=1000, iteration_id="iter:pending", tool_registry=registry)
        started = tool_call_start_event(ToolCallEvent(id="unregistered", name=name, arguments={}),
            started_epoch=1, iteration_id="iter:pending", tool_registry=registry)
        assert "mcp_source" not in pending.data
        assert "mcp_source" not in started.data
