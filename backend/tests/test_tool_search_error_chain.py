from __future__ import annotations

import asyncio
from copy import deepcopy
import json

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import ExecutionJournal
from backend.agent.message import AgentEvent
from backend.agent.query_journal import QueryJournalRecorder
from backend.agent.state import AgentState
from backend.agent.tool_execution import store_result
from backend.artifact.store import ArtifactStore
from backend.config import LLMSettings
from backend.llm.base import StreamEventType, ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.mcp.client import MCPToolDef
from backend.mcp.registry import MCPToolProxy
from backend.permissions.context import PermissionContext, ToolCallSource, ToolExecutionContext
from backend.tools.base import execution_exception_result
from backend.tools.registry import ToolRegistry
from backend.tools.tool_search import ToolSearchTool
from backend.tools.toolsets import ToolsetPolicy


def search_context(tmp_path):
    registry = ToolRegistry()
    tool = MCPToolProxy("error-fixture", MCPToolDef("inspect_records", "Inspect records",
        input_schema={"type": "object", "properties": {"record": {"type": "string"}}, "required": ["record"]},
        annotations={"readOnlyHint": True}), None)
    registry.register(tool)
    search = ToolSearchTool(registry)
    registry.register(search)
    state = AgentState(user_message="Inspect the records", conversation_id="search-error-owner")
    ctx = ToolExecutionContext(permission=PermissionContext(mode="bypass"), conversation_id=state.conversation_id,
        tool_registry=registry, artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        metadata={"_agent_state": state, "_toolset_policy": ToolsetPolicy(supports_search_tool=True)})
    return registry, search, state, ctx, tool.name


@pytest.mark.asyncio
async def test_native_search_failures_keep_empty_outputs_and_local_errors_through_http_and_journal_reload(tmp_path):
    registry, search, state, ctx, loaded_name = search_context(tmp_path)
    builder = ContextBuilder()
    builder.append_user(state.user_message)
    journal = ExecutionJournal("search-error-owner", base_dir=tmp_path / "journal")
    journal.append("user_prompt", {"content": state.user_message})
    recorder = QueryJournalRecorder(journal=journal, metadata={}, state=state, context_builder=builder,
        turn_kernel=None, conversation_id=state.conversation_id)
    expected, failed_ids, observations = {}, [], []
    cases = [
        ("zero", {"query": "inspect", "limit": 0}),
        ("empty", {"query": " "}),
        ("execution", {"query": "inspect"}),
        ("no-hit", {"query": "zzzzunmatched"}),
        ("hit", {"query": "inspect records", "limit": 1}),
    ]
    for call_id, args in cases:
        call = ToolCallEvent(call_id, "tool_search", args, native_type="tool_search_call")
        builder.append_assistant_tool_calls([call])
        recorder.record_event(AgentEvent("tool_call", {"id": call.id, "name": call.name,
            "args": call.arguments, "native_type": call.native_type}))
        before_loaded = set(state.loaded_deferred_tools)
        result = (execution_exception_result(RuntimeError("recoverable catalog failure")) if call_id == "execution"
            else await search.execute(call.arguments, context=ctx))
        original = deepcopy(result)
        event = store_result(call, result, builder, state, tool_ctx=ctx, tool_registry=registry)
        assert result == original
        expected[call_id] = ([] if call_id in {"zero", "empty", "execution"} else deepcopy(result.tool_search_output))
        if call_id in {"zero", "empty", "execution"}:
            failed_ids.append(call_id)
            assert event.data["is_error"] is True and event.data["status"] == "failed"
            assert result.content in builder._history[-1].content
            assert state.loaded_deferred_tools == before_loaded
        assert "tool_search_output" not in event.data
        record_output = deepcopy(state.tool_calls[-1].result_payload.get("tool_search_output"))
        recorder.record_event(event)
        observations.append((call_id, record_output, deepcopy(journal.read_events()[-1].payload.get("tool_search_output"))))
    assert expected["no-hit"] == [] and expected["hit"]
    assert state.loaded_deferred_tools == {loaded_name}
    # A same-named ordinary function remains an ordinary error output.
    ordinary = ToolCallEvent("ordinary", "tool_search", {"query": "", "limit": 0})
    builder.append_assistant_tool_calls([ordinary])
    recorder.record_event(AgentEvent("tool_call", {"id": ordinary.id, "name": ordinary.name, "args": ordinary.arguments}))
    ordinary_event = store_result(ordinary, await search.execute(ordinary.arguments, context=ctx), builder, state,
        tool_ctx=ctx, tool_registry=registry)
    assert builder._history[-1].tool_search_output is None
    recorder.record_event(ordinary_event)
    snapshot_path = tmp_path / "snapshot.json"
    snapshot_path.write_text(json.dumps(builder.export_snapshot()))
    cold = ContextBuilder()
    cold.load_snapshot(json.loads(snapshot_path.read_text()))
    replay_path = tmp_path / "journal-history.json"
    replay_path.write_text(json.dumps(ExecutionJournal("search-error-owner", base_dir=tmp_path / "journal").reconstruct_history()))
    replay = ContextBuilder()
    replay.load_snapshot({"history": json.loads(replay_path.read_text())})
    requests, errors, writers = [], [], set()

    async def receive(reader, writer):
        writers.add(writer)
        try:
            headers = await reader.readuntil(b"\r\n\r\n")
            length = next(int(line.split(b":", 1)[1]) for line in headers.split(b"\r\n")
                if line.lower().startswith(b"content-length:"))
            raw = await reader.readexactly(length)
            index = len(requests)
            (tmp_path / f"request-{index}.headers").write_bytes(headers)
            (tmp_path / f"request-{index}.body").write_bytes(raw)
            requests.append(json.loads(raw))
            item = {"type": "message", "id": f"message-{index}", "role": "assistant", "phase": "final_answer",
                "content": [{"type": "output_text", "text": "Fixture accepted", "annotations": []}]}
            event = {"type": "response.completed", "response": {"id": f"response-{index}", "status": "completed",
                "output": [item], "output_text": "Fixture accepted", "usage": {"input_tokens": 100, "output_tokens": 2}}}
            payload = ("data: " + json.dumps(event) + "\n\n").encode()
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: "
                + str(len(payload)).encode() + b"\r\n\r\n" + payload)
            await writer.drain()
        except Exception as exc:
            errors.append(repr(exc))
        finally:
            writer.close()
            await writer.wait_closed()
            writers.discard(writer)

    server = await asyncio.start_server(receive, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    adapter = OpenAIAdapter(LLMSettings(provider="custom", api_key="local-fixture", model="local-fixture",
        base_url=f"http://127.0.0.1:{port}/v1", wire_api="responses", responses_websocket=False,
        supports_search_tool=True, max_tokens=128))
    try:
        for current in (builder, cold, replay):
            events = [event async for event in adapter.stream_chat(current._history)]
            assert any(event.type == StreamEventType.DONE for event in events)
        assert not errors and len(requests) == 3
        for request in requests:
            calls = {item["call_id"]: item for item in request["input"] if item.get("type") == "tool_search_call"}
            outputs = {item["call_id"]: item for item in request["input"] if item.get("type") == "tool_search_output"}
            assert set(calls) == set(outputs) == set(expected)
            for call_id, tools in expected.items():
                assert outputs[call_id] == {"type": "tool_search_output", "call_id": call_id,
                    "status": "completed", "execution": "client", "tools": tools}
            generic = [item for item in request["input"] if item.get("type") == "function_call_output"]
            assert len(generic) == 1 and generic[0]["call_id"] == "ordinary" and "query" in generic[0]["output"]
        for current in (builder, cold, replay):
            messages = {message.tool_call_id: message for message in current._history if message.role == "tool"}
            assert all(messages[call_id].is_error and messages[call_id].tool_search_output == [] for call_id in failed_ids)
        for call_id, record_output, journal_output in observations:
            assert record_output == journal_output == expected[call_id]
    finally:
        await adapter.aclose()
        server.close()
        await server.wait_closed()
        for writer in list(writers):
            writer.close()
            await writer.wait_closed()


@pytest.mark.asyncio
async def test_code_mode_nested_search_errors_keep_the_script_result_contract(tmp_path):
    registry, search, state, ctx, _ = search_context(tmp_path)
    call = ToolCallEvent("nested", "tool_search", {"query": "inspect", "limit": 0})
    ctx.tool_call_id = call.id
    ctx.call_sources[call.id] = ToolCallSource(kind="code_mode", parent_call_id="script", cell_id="cell")
    results = []
    ctx.result_sink = lambda current, result: results.append((current, result))
    builder = ContextBuilder()
    builder.append_user("Run the script")
    before = builder.export_snapshot()
    event = store_result(call, await search.execute(call.arguments, context=ctx), builder, state,
        tool_ctx=ctx, tool_registry=registry)
    assert builder.export_snapshot() == before and len(results) == 1
    assert results[0][0] is call and results[0][1].tool_search_output is None
    assert results[0][1].is_error and event.data["is_error"] and not state.loaded_deferred_tools


@pytest.mark.asyncio
@pytest.mark.parametrize("search_first", [True, False])
@pytest.mark.parametrize("snapshot", [True, False])
async def test_interrupted_search_and_function_share_id_in_journal(tmp_path, search_first, snapshot):
    _, search, _, ctx, _ = search_context(tmp_path)
    args = {"query": "inspect records", "limit": 1}
    tools = (await search.execute(args, context=ctx)).tool_search_output
    assert tools
    lookup = {"id": "shared", "name": "tool_search", "native_type": "tool_search_call", "arguments": args}
    ordinary = {"id": "shared", "name": "inspect", "arguments": {"path": "one"}}
    calls = [lookup, ordinary] if search_first else [ordinary, lookup]
    message = {"role": "assistant", "content": "", "timestamp_ms": 123, "tool_calls": calls}
    journal = ExecutionJournal("shared", base_dir=tmp_path / "journal")
    if snapshot:
        journal.append_lifecycle("snapshot", {"context_snapshot": {"history": [message]}})
    else:
        journal.append_lifecycle("provider_item_committed", {"message": message})
    for call in reversed(calls):
        journal.append_tool_use(call)
        result = ({"tool_search_output": tools} if call is lookup else
                  {"status": "cancelled", "content": "cancelled", "is_error": True})
        journal.append_tool_result({"id": "shared", **result}, tool_name=call["name"])
    recovered = ExecutionJournal("shared", base_dir=tmp_path / "journal").reconstruct_history()
    assert [m["role"] for m in recovered] == ["assistant", "tool", "tool"]
    assert recovered[0]["tool_calls"] == calls
    assert recovered[1 if not search_first else 2]["tool_search_output"] == tools
    assert recovered[1 if search_first else 2]["content"] == "cancelled"
