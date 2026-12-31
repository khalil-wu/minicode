"""Codex 37103d7f core/src/context_manager/history.rs keeps model item order in for_prompt."""

from copy import deepcopy
import asyncio
import json
from pathlib import Path
import sys

import httpx
import pytest

from backend.agent.compaction import trim_compaction_input
from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import ExecutionJournal
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.run_context import RunContext
from backend.config import AppConfig, LLMSettings
from backend.llm.base import LLMMessage, StreamEventType, ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.tools.test_committed_tool_scheduling import WorkTool, run_case
from backend.tests.responses.test_responses_websocket import function_call, terminal
from backend.tests.tools.test_tool_search_error_chain import search_context
from backend.tools.base import ToolResult


@pytest.mark.asyncio
async def test_output_ids_belong_to_the_admitted_tool_variant_and_survive_snapshot_replay(tmp_path):
    issued = []

    def next_id(prefix):
        issued.append(prefix)
        return f"{prefix}_{len(issued)}"

    settings = LLMSettings(api_key="fixture", wire_api="responses", supports_custom_tools=True)
    adapter = OpenAIAdapter(settings)
    try:
        context = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        context.bind_tool_context(ToolExecutionContext(PermissionContext(),
            run_context=RunContext(response_item_id_generator=next_id)))
        context.append_user("Check the tool results.")
        items = [function_call(), {"type": "custom_tool_call", "id": "ctc_2", "call_id": "call-2",
            "name": "apply_patch", "input": "patch"}, {"type": "tool_search_call", "id": "tsc_3",
            "call_id": "call-3", "execution": "client", "arguments": {"query": "inspect"}}]
        calls = [ToolCallEvent(item["call_id"], item.get("name", "tool_search"), {}) for item in items]
        context.append_assistant_tool_calls(calls, provider_items=items)
        context.append_tool_result("call-1", "inspect", ToolResult("failed", is_error=True))
        context.append_tool_result("call-2", "apply_patch", ToolResult("done"))
        context.append_tool_result("call-3", "tool_search", ToolResult("", tool_search_output=[]))
        restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        restored.load_snapshot(json.loads(json.dumps(context.export_snapshot())))
        for builder in (context, restored):
            outputs = [i for i in adapter._build_responses_input(builder._history) if i["type"].endswith("_output")]
            assert [(o["type"], o["id"], o["call_id"]) for o in outputs] == [
                ("function_call_output", "fco_1", "call-1"), ("custom_tool_call_output", "ctco_2", "call-2"),
                ("tool_search_output", "tso_3", "call-3"),
            ]
        assert issued == ["fco", "ctco", "tso"]
    finally:
        await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("admitted_ids", [True, False])
async def test_result_ids_survive_journal_recovery_before_next_snapshot(tmp_path, admitted_ids):
    from backend.agent.query_journal import QueryJournalRecorder
    from backend.agent.state import AgentState
    from backend.agent.tool_execution import store_result

    requests = []

    def respond(request):
        requests.append(json.loads(request.content)["input"])
        return httpx.Response(200, headers={"content-type": "text/event-stream"},
            content=f"data: {json.dumps(terminal('resumed'))}\n\n".encode())

    settings = LLMSettings(api_key="fixture", wire_api="responses", base_url="https://fixture.invalid/v1",
        supports_custom_tools=True)
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(settings, http_client=client)
        context = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        if admitted_ids:
            context.bind_tool_context(ToolExecutionContext(PermissionContext(),
                run_context=RunContext(response_item_id_generator=lambda prefix: prefix + "_original")))
        items = [function_call(), {"type": "custom_tool_call", "id": "ctc_2", "call_id": "call-2",
            "name": "apply_patch", "input": "patch"}, {"type": "tool_search_call", "id": "tsc_3",
            "call_id": "call-3", "execution": "client", "arguments": {}}]
        calls = [ToolCallEvent(item["call_id"], item.get("name", "tool_search"), {},
            native_type="tool_search_call" if item["type"] == "tool_search_call" else "") for item in items]
        context.append_assistant_tool_calls(calls, provider_items=items)
        journal = ExecutionJournal("result-ids", base_dir=tmp_path)
        journal.append_lifecycle("snapshot", {"context_snapshot": context.export_snapshot()})
        state = AgentState(user_message="Check tool results")
        recorder = QueryJournalRecorder(journal=journal, metadata={}, state=state, context_builder=context,
            turn_kernel=None, conversation_id="", tool_names={call.id: call.name for call in calls})
        for call in calls:
            journal.append_tool_use({"id": call.id, "name": call.name, "args": {}, "native_type": call.native_type})
            event = store_result(call, ToolResult("failure", is_error=True), context, state)
            event.data["model_item_id"] = "untrusted-display-id"
            recorder.record_event(event)
            assert event.data["model_item_id"] == "untrusted-display-id"

        # Simulate interruption after tool completion but before another full snapshot.
        restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        restored.load_snapshot(ExecutionJournal("result-ids", base_dir=tmp_path).reconstruct_context_snapshot())
        for builder in (context, restored):
            events = [event async for event in adapter.stream_chat(builder._history)]
            assert any(event.type == StreamEventType.DONE for event in events)
            outputs = [item for item in requests[-1] if item["type"].endswith("_output")]
            expected = ["fco_original", "ctco_original", "tso_original"] if admitted_ids else [None] * 3
            assert [item.get("id") for item in outputs] == expected
        assert requests[0] == requests[1]


@pytest.mark.asyncio
async def test_repaired_outputs_stay_prompt_only_and_stable_across_snapshot_replay(tmp_path):
    adapter = OpenAIAdapter(LLMSettings(api_key="fixture", wire_api="responses", supports_custom_tools=True))
    try:
        context = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        calls = [
            {"type": "function_call", "call_id": "legacy", "name": "inspect", "arguments": "{}"},
            {"type": "custom_tool_call", "id": "ctc_2", "call_id": "patch", "name": "apply_patch", "input": "patch"},
            {"type": "tool_search_call", "id": "tsc_3", "call_id": "search", "execution": "client", "arguments": {}},
            function_call(),
        ]
        context.append_assistant_tool_calls(
            [ToolCallEvent(i["call_id"], i.get("name", "tool_search"), {}) for i in calls], provider_items=calls)
        context.append_tool_result("call-1", "inspect", ToolResult("real error", is_error=True))
        assert context._history_store.repair() == 3
        restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        restored.load_snapshot(json.loads(json.dumps(context.export_snapshot())))
        for builder in (context, restored):
            replay = adapter._build_responses_input(builder._history)
            assert replay[::2] == calls
            assert replay[1:7:2] == [
                {"type": "function_call_output", "call_id": "legacy", "output": "aborted"},
                {"type": "custom_tool_call_output", "call_id": "patch", "output": "aborted",
                 "id": "ctco_8d1690d6-ba73-55d8-bf57-8655de999df5"},
                {"type": "tool_search_output", "call_id": "search", "status": "completed", "execution": "client",
                 "tools": [], "id": "tso_ee3d0693-5559-52d3-b0a2-e77eac42fe12"},
            ]
            assert "real error" in replay[-1]["output"]
            assert "outcome is unknown" in builder._history[-1].content
    finally:
        await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("has_source", [True, False])
async def test_legacy_search_without_typed_output_repairs_by_call_type_not_text(tmp_path, has_source):
    # Codex 37103d7f normalize.rs:78–94, 171–233 pairs outputs by type and call ID.
    adapter = OpenAIAdapter(LLMSettings(api_key="fixture", wire_api="responses"))
    try:
        context = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        search = {"type": "tool_search_call", "id": "tsc_3", "call_id": "search",
                  "execution": "client", "arguments": {"query": "inspect"}}
        context.append_assistant_tool_calls([
            ToolCallEvent("search", "tool_search", search["arguments"], native_type="tool_search_call"),
            ToolCallEvent("call-1", "inspect", {}),
        ], provider_items=[search, function_call()] if has_source else [function_call()])
        assert context._history_store.repair() == 2
        snapshot = json.loads(json.dumps(context.export_snapshot()))
        for entry in snapshot["history"][1:]:
            del entry["content_kind"]
        restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        restored.load_snapshot(snapshot)
        replay = adapter._build_responses_input(restored._history)
        expected = {"type": "tool_search_output", "call_id": "search", "status": "completed",
                    "execution": "client", "tools": []}
        if has_source:
            expected["id"] = "tso_ee3d0693-5559-52d3-b0a2-e77eac42fe12"
            assert replay[:3] == [search, expected, function_call()]
        else:
            assert replay[:3] == [function_call(), {k: v for k, v in search.items() if k != "id"}, expected]
        # A legacy function error without provenance is indistinguishable from real tool text.
        assert len(replay) == 4 and replay[3]["output"] == snapshot["history"][2]["content"]
        assert all("outcome is unknown" in msg.content for msg in restored._history[1:])
    finally:
        await adapter.aclose()


@pytest.mark.asyncio
async def test_tool_then_reasoning_keeps_provider_order_on_next_request_and_snapshot_restore(tmp_path):
    output = [function_call(), {"type": "reasoning", "id": "after-call", "summary": [],
                                "encrypted_content": "opaque-fixture"}]

    async def respond(request, _reader, writer):
        assert (request.method, request.path) == ("POST", "/v1/responses")
        if request.index == 1:
            frames = [{"type": "response.output_item.done", "output_index": index, "item": item}
                      for index, item in enumerate(output)]
            await send_sse(writer, [*frames, terminal("first", output=output)])
        else:
            await send_sse(writer, [terminal(f"response-{request.index}")])

    async with http_endpoint(respond) as endpoint, httpx.AsyncClient(trust_env=False) as client:
        settings = LLMSettings(api_key="fixture", provider="openai", model="fixture-model",
                               base_url=endpoint.url + "/v1", wire_api="responses", proxy_mode="direct")
        tool = WorkTool("inspect")
        adapter = OpenAIAdapter(settings, http_client=client)
        try:
            state, context, _ = await run_case(tmp_path, adapter, [tool])
            assert state.terminal_status == "completed", state.stopped_reason
            assert tool.executions == 1
            snapshot = json.loads(json.dumps(context.export_snapshot()))
            assistant = next(entry for entry in snapshot["history"] if entry.get("tool_calls"))
            assert assistant["provider_items"] == output
        finally:
            await adapter.aclose()

        adapter = OpenAIAdapter(settings, http_client=client)
        try:
            restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
            restored.load_snapshot(snapshot)
            events = [event async for event in adapter.stream_chat([
                *restored._history, LLMMessage(role="user", content="Continue.", is_user_input=True),
            ])]
            assert events[-1].type == StreamEventType.DONE
        finally:
            await adapter.aclose()

    assert len(endpoint.requests) == 3
    for request in endpoint.requests[1:]:
        replay = [item for item in request.body["input"] if item.get("type") in
                  {"function_call", "reasoning", "function_call_output"}]
        assert replay[:-1] == output
        assert replay[-1]["type"] == "function_call_output"
        assert replay[-1]["call_id"] == "call-1"
        assert "id" not in replay[-1]  # The standalone SDK supplied no session ID generator.
        assert "inspect finished" in replay[-1]["output"]


@pytest.mark.asyncio
async def test_interleaved_native_items_and_legacy_preamble_keep_their_positions():
    adapter = OpenAIAdapter(LLMSettings(api_key="fixture", provider="openai", model="fixture-model",
                                        base_url="https://fixture.invalid/v1", wire_api="responses"))
    try:
        reasoning = {"type": "reasoning", "id": "reason", "encrypted_content": "opaque-fixture"}
        call = function_call()
        message = {"type": "message", "role": "assistant", "id": "update", "phase": "commentary",
                   "content": [{"type": "output_text", "text": "Checking."}]}
        search = {"type": "tool_search_call", "id": "lookup", "call_id": "call-2",
                  "execution": "client", "arguments": {"query": "inspect"}}
        items = [call, message, search, reasoning]
        original = deepcopy(items)
        assistant = LLMMessage(role="assistant", content="Checking.", provider_items=items,
                               tool_calls=[ToolCallEvent(id="call-1", name="inspect", arguments={})])
        assert adapter._build_responses_input([assistant]) == [call, message, search, {**reasoning, "summary": []}]
        assert items == original

        legacy = LLMMessage(role="assistant", content="Checking.", phase="commentary",
                            provider_items=[reasoning, call])
        assert adapter._build_responses_input([legacy]) == [
            {**reasoning, "summary": []}, {key: value for key, value in message.items() if key != "id"}, call,
        ]
        assert "summary" not in reasoning
    finally:
        await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("compacted", [False, True])
@pytest.mark.parametrize("typed", [False, True])
async def test_search_pairing_across_messages_and_compaction(compacted, typed):
    adapter = OpenAIAdapter(LLMSettings(api_key="fixture", wire_api="responses"))
    try:
        call = {"type": "tool_search_call", "call_id": "search", "execution": "client",
                "arguments": {"query": "inspect"}}
        source = call
        if compacted:
            source = {"type": "responses_compaction", "origin": adapter.native_context_origin,
                      "output": [{"type": "compaction", "encrypted_content": "fixture"}, call]}
        messages = [LLMMessage(role="assistant", content="", provider_items=[source]),
                    LLMMessage(role="assistant", content="Still looking"),
                    LLMMessage(role="tool", content="legacy", tool_call_id="search")]
        tools = [{"type": "function", "name": "inspect"}] if typed else []
        if typed:
            messages.append(LLMMessage(role="tool", content="", tool_call_id="search", tool_search_output=tools))
        original = deepcopy(messages)
        replay = adapter._build_responses_input(messages)
        outputs = [item for item in replay if item.get("call_id") == "search" and item != call]
        assert outputs == [{"type": "tool_search_output", "call_id": "search", "status": "completed",
                            "execution": "client", "tools": tools}]
        assert replay.index(outputs[0]) == replay.index(call) + (2 if typed else 1)
        assert messages == original
    finally:
        await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("compacted", [False, True])
async def test_snapshot_repair_preserves_delayed_native_search_result(tmp_path, compacted):
    adapter = OpenAIAdapter(LLMSettings(api_key="fixture", wire_api="responses"))
    try:
        context = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        call = {"type": "tool_search_call", "call_id": "search", "execution": "client",
                "arguments": {"query": "inspect"}}
        if compacted:
            window = {"type": "responses_compaction", "origin": adapter.native_context_origin,
                      "output": [{"type": "compaction", "encrypted_content": "fixture"}, call]}
            context._history_store.append(LLMMessage(role="assistant", content="", provider_items=[window]))
        else:
            context.append_assistant_tool_calls([
                ToolCallEvent("search", "tool_search", call["arguments"], native_type="tool_search_call"),
            ], provider_items=[call])
        context._history_store.append(LLMMessage(role="assistant", content="Still looking"))
        tools = [{"type": "function", "name": "inspect"}]
        context.append_tool_result("search", "tool_search", ToolResult("", tool_search_output=tools))
        restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        # Live append groups the result next to its call. Simulate an older
        # serialized provider sequence in which another message intervenes.
        snapshot = json.loads(json.dumps(context.export_snapshot()))
        history = snapshot["history"]
        if history[-1]["role"] != "tool":
            history[-1], history[-2] = history[-2], history[-1]
        restored.load_snapshot(snapshot)
        assert restored._history_store.repair() == 0
        replay = adapter._build_responses_input(restored._history)
        assert replay[-1]["tools"] == tools
        assert replay[-2]["role"] == "assistant"
    finally:
        await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("compacted", [False, True])
@pytest.mark.parametrize("custom", [False, True])
async def test_delayed_search_does_not_consume_another_call_with_same_id(tmp_path, compacted, custom):
    adapter = OpenAIAdapter(LLMSettings(api_key="fixture", wire_api="responses", supports_custom_tools=True))
    try:
        context = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        search = {"type": "tool_search_call", "call_id": "shared", "execution": "client",
                  "arguments": {"query": "inspect"}}
        if compacted:
            window = {"type": "responses_compaction", "origin": adapter.native_context_origin,
                      "output": [{"type": "compaction", "encrypted_content": "fixture"}, search]}
            context._history_store.append(LLMMessage(role="assistant", content="", provider_items=[window]))
        else:
            context.append_assistant_tool_calls([
                ToolCallEvent("shared", "tool_search", search["arguments"], native_type="tool_search_call"),
            ], provider_items=[search])
        call = ({"type": "custom_tool_call", "call_id": "shared", "name": "apply_patch", "input": "patch"}
                if custom else {**function_call(), "call_id": "shared"})
        context.append_assistant_tool_calls([ToolCallEvent("shared", call["name"], {})], provider_items=[call])
        context.append_tool_result("shared", call["name"], ToolResult("done"))
        tools = [{"type": "function", "name": "inspect"}]
        context.append_tool_result("shared", "tool_search", ToolResult("", tool_search_output=tools))
        restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        restored.load_snapshot(json.loads(json.dumps(context.export_snapshot())))
        assert restored._history_store.repair() == 0
        for messages in (restored._history, context._history, context._get_history_within_budget()):
            replay = adapter._build_responses_input(messages)
            assert [i["type"] for i in replay if i.get("call_id") == "shared"] == [
                "tool_search_call", call["type"], call["type"] + "_output", "tool_search_output",
            ]
            assert replay[-2]["output"] == "done"
            assert replay[-1]["tools"] == tools
    finally:
        await adapter.aclose()


@pytest.mark.parametrize("search_first", [False, True])
@pytest.mark.parametrize("output_first", [False, True])
def test_overflow_trimming_pairs_search_by_type_and_id(search_first, output_first):
    search = LLMMessage(role="assistant", content="", tool_calls=[
        ToolCallEvent("shared", "tool_search", {}, native_type="tool_search_call"),
    ])
    result = LLMMessage(role="tool", content="", tool_call_id="shared", tool_search_output=[])
    ordinary = LLMMessage(role="assistant", content="", tool_calls=[ToolCallEvent("shared", "inspect", {})])
    done = LLMMessage(role="tool", content="done", tool_call_id="shared")
    removed, kept = (search, result), (ordinary, done)
    if not search_first:
        removed, kept = kept, removed
    if output_first:
        removed = removed[::-1]
    assert trim_compaction_input([removed[0], *kept, removed[1]]) == list(kept)


@pytest.mark.asyncio
@pytest.mark.parametrize("search_first", [True, False])
@pytest.mark.parametrize("result_first", [True, False])
async def test_parallel_search_and_function_shared_id_across_websocket_restart(tmp_path, search_first, result_first):
    from backend.tests.responses.test_responses_websocket import collect, endpoint

    async def respond(socket, request, index):
        await socket.send(json.dumps(terminal(str(index))))

    search = {"type": "tool_search_call", "call_id": "call-1", "execution": "client",
              "arguments": {"query": "inspect"}}
    items = [search, function_call()] if search_first else [function_call(), search]
    tools = [{"type": "function", "name": "inspect"}]
    results = [("tool_search", ToolResult("", tool_search_output=tools)), ("inspect", ToolResult("done"))]
    if not result_first:
        results.reverse()
    snapshot = tmp_path / "history.json"
    for restored in (False, True):
        async with endpoint(respond, handle_warmup=True) as (adapter, requests, connections):
            context = ContextBuilder(llm=adapter, workspace_root=tmp_path)
            if restored:
                context.load_snapshot(json.loads(snapshot.read_text()))
            else:
                context.append_user("inspect")
                context.append_assistant_tool_calls([
                    ToolCallEvent(item["call_id"], item.get("name", "tool_search"), {},
                                  native_type="tool_search_call" if item is search else "") for item in items
                ], provider_items=items)
                for name, value in results:
                    context.append_tool_result("call-1", name, value)
                snapshot.write_text(json.dumps(context.export_snapshot()))
            assert context._history_store.repair() == 0
            messages = context._get_history_within_budget()
            batch = next(i for i, message in enumerate(messages) if message.tool_calls)
            assert trim_compaction_input(messages[batch:]) == []
            assert (await collect(adapter, messages))[-1].type == StreamEventType.DONE
            assert len(connections) == len(requests) == 1
            assert "previous_response_id" not in requests[0]
            paired = [item for item in requests[0]["input"] if item.get("call_id") == "call-1"]
            assert paired[:2] == items
            assert len(paired) == 4
            assert paired[2 if result_first else 3]["tools"] == tools
            assert paired[3 if result_first else 2]["output"] == "done"


@pytest.mark.asyncio
@pytest.mark.parametrize("search_first", [False, True])
@pytest.mark.parametrize("recorded", ["inspect", "tool_search", None])
async def test_shared_id_repairs_only_the_missing_variant(tmp_path, search_first, recorded):
    adapter = OpenAIAdapter(LLMSettings(api_key="fixture", wire_api="responses"))
    try:
        context = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        search = {"type": "tool_search_call", "call_id": "call-1", "execution": "client", "arguments": {}}
        items = [search, function_call()] if search_first else [function_call(), search]
        context.append_assistant_tool_calls([
            ToolCallEvent("call-1", item.get("name", "tool_search"), {},
                          native_type="tool_search_call" if item is search else "") for item in items
        ], provider_items=items)
        tools = [{"type": "function", "name": "inspect"}]
        if recorded:
            value = ToolResult("done") if recorded == "inspect" else ToolResult("", tool_search_output=tools)
            context.append_tool_result("call-1", recorded, value)
        assert context._history_store.repair() == (1 if recorded else 2)
        restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        restored.load_snapshot(json.loads(json.dumps(context.export_snapshot())))
        for builder in (context, restored):
            assert builder._history_store.repair() == 0
            replay = adapter._build_responses_input(builder._get_history_within_budget())
            paired = [item for item in replay if item.get("call_id") == "call-1"]
            assert len(paired) == 4
            assert [i["tools"] for i in paired if i["type"] == "tool_search_output"] == [
                tools if recorded == "tool_search" else []]
            assert [i["output"] for i in paired if i["type"] == "function_call_output"] == [
                "done" if recorded == "inspect" else "aborted"]
    finally:
        await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("custom_first", [False, True])
@pytest.mark.parametrize("recorded", [(), ("inspect",), ("apply_patch",),
                                      ("inspect", "apply_patch"), ("apply_patch", "inspect")])
async def test_shared_function_and_custom_call_replay(tmp_path, custom_first, recorded):
    adapter = OpenAIAdapter(LLMSettings(api_key="fixture", wire_api="responses", supports_custom_tools=True))
    try:
        context = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        context.bind_tool_context(ToolExecutionContext(PermissionContext(),
            run_context=RunContext(response_item_id_generator=lambda prefix: prefix + "_actual")))
        custom = {"type": "custom_tool_call", "id": "ctc_2", "call_id": "call-1",
                  "name": "apply_patch", "input": "patch"}
        items = [custom, function_call()] if custom_first else [function_call(), custom]
        message = context.append_assistant_tool_calls([
            ToolCallEvent("call-1", item["name"], {}) for item in items
        ], provider_items=items)
        for name in recorded:
            context.append_tool_result("call-1", name, ToolResult(name))
        context.settle_streamed_tool_message(message)
        assert [m.name for m in context._history[1:]] == [i["name"] for i in items if i["name"] in recorded]
        assert context._history_store.repair() == 2 - len(recorded)
        restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        restored.load_snapshot(json.loads(json.dumps(context.export_snapshot())))
        for builder in (context, restored):
            assert builder._history_store.repair() == 0
            history = builder._get_history_within_budget()
            replay = adapter._build_responses_input(history)
            assert len(replay) == 4
            for item in items:
                name = item["name"]
                prefix = "ctco" if name == "apply_patch" else "fco"
                output, = [i for i in replay if i["type"] == item["type"] + "_output"]
                assert output["output"] == (name if name in recorded else "aborted")
                assert output["id"].startswith(prefix + "_")
                if name in recorded:
                    assert output["id"] == prefix + "_actual"
                else:
                    assert replay[replay.index(item) + 1] == output
            assert trim_compaction_input(history) == []
    finally:
        await adapter.aclose()


@pytest.mark.asyncio
async def test_completed_custom_call_does_not_retype_a_later_function_with_reused_id(tmp_path):
    class Inspect(WorkTool):
        def get_schema(self):
            schema = super().get_schema()
            schema.parameters["properties"]["text"] = {"type": "string"}
            schema.freeform = {"input_field": "text", "description": "Inspect", "format": {"type": "text"}}
            return schema

    calls = [{"type": "custom_tool_call", "id": "ctc_1", "call_id": "call-1",
              "name": "inspect", "input": "first", "status": "completed"}, function_call()]

    async def respond(request, _reader, writer):
        output = calls[request.index - 1:request.index]
        frames = [{"type": "response.output_item.done", "output_index": 0, "item": item} for item in output]
        await send_sse(writer, [*frames, terminal(f"response-{request.index}", output=output or None)])

    async with http_endpoint(respond) as endpoint, httpx.AsyncClient(trust_env=False) as client:
        settings = LLMSettings(api_key="fixture", provider="openai", model="fixture-model", supports_custom_tools=True,
                               base_url=endpoint.url + "/v1", wire_api="responses", proxy_mode="direct")
        tool = Inspect("inspect")
        adapter = OpenAIAdapter(settings, http_client=client)
        try:
            state, context, _ = await run_case(tmp_path, adapter, [tool])
            assert state.terminal_status == "completed", state.stopped_reason
            assert tool.executions == 2
            restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
            restored.load_snapshot(json.loads(json.dumps(context.export_snapshot())))
            for replay in (endpoint.requests[2].body["input"], adapter._build_responses_input(restored._history)):
                paired = [item for item in replay if item.get("call_id") == "call-1"]
                assert [i["type"] for i in paired] == ["custom_tool_call", "custom_tool_call_output",
                                                       "function_call", "function_call_output"]
                assert all("inspect finished" in item["output"] for item in paired[1::2])
        finally:
            await adapter.aclose()


def _search_settings(base_url, enabled):
    return LLMSettings(api_key="fixture", provider="openai", model="fixture-model",
                       base_url=base_url, wire_api="responses", proxy_mode="direct",
                       supports_search_tool=enabled)


async def _resume_from_disk(workspace, base_url, enabled):
    settings = _search_settings(base_url, enabled)
    async with httpx.AsyncClient(trust_env=False) as client:
        adapter = OpenAIAdapter(settings, http_client=client)
        try:
            journal = ExecutionJournal("schedule-test", base_dir=workspace / "journals")
            context = ContextBuilder(llm=adapter, workspace_root=workspace)
            context.load_snapshot({"history": journal.reconstruct_history()})
            resumed = [event async for event in adapter.stream_chat(context._history)]
            assert any(event.type == StreamEventType.DONE for event in resumed)
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("search_first", [True, False])
@pytest.mark.parametrize("stream", ["terminal", "incremental", "disconnect", "cancel"])
@pytest.mark.parametrize("enabled", [True, False])
async def test_stream_client_search_and_function_reusing_call_id(tmp_path, search_first, stream, enabled):
    cancel = asyncio.Event()
    waits = []

    def observe(event):
        if event.type == "agent.progress" and event.data.get("retry_attempt") == 1:
            waits.append(event.data["retry_after_ms"])
            if stream == "cancel":
                asyncio.get_running_loop().call_soon(cancel.set)

    search = {"type": "tool_search_call", "id": "tsc_1", "call_id": "call-1", "execution": "client",
              "arguments": {"query": "inspect"}}
    output = [search, function_call()] if search_first else [function_call(), search]

    async def respond(request, _reader, writer):
        if request.index == 1:
            frames = [] if stream == "terminal" else [{"type": f"response.output_item.{phase}", "output_index": index, "item": item}
                      for index, item in enumerate(output) for phase in ("added", "done")]
            if stream in {"terminal", "incremental"}:
                frames.append(terminal("first", output=output))
            await send_sse(writer, frames)
        else:
            await send_sse(writer, [terminal(f"response-{request.index}")])

    async with http_endpoint(respond) as endpoint, httpx.AsyncClient(trust_env=False) as client:
        settings = _search_settings(endpoint.url + "/v1", enabled)
        inspect, lookup = WorkTool("inspect"), WorkTool("tool_search")
        registry, native, _, ctx, loaded = search_context(tmp_path)
        tools = registry.get_tools() if enabled else [lookup]
        expected = (await native.execute(search["arguments"], context=ctx)).tool_search_output if enabled else []
        adapter = OpenAIAdapter(settings, http_client=client)
        try:
            snapshot = ModelExecutionSnapshot(config=AppConfig(llm=settings), llm=adapter,
                                              provider=settings.provider, model=settings.model)
            state, context, events = await run_case(tmp_path, adapter, [inspect, *tools], model_execution=snapshot,
                                                    cancel_event=cancel, observe=observe)
            assert len(waits) == int(stream in {"cancel", "disconnect"})
            assert all(delay > 0 for delay in waits)
            if stream == "cancel":
                assert cancel.is_set() and len(endpoint.requests) == 1
                assert state.terminal_status == "cancelled"
            else:
                assert state.terminal_status == "completed", state.stopped_reason
            assert inspect.executions == 1
            assert (loaded in state.loaded_deferred_tools) == enabled
            if not enabled:
                assert lookup.executions == 0
            assert sum("capability policy" in e.data.get("summary", "") for e in events if e.type == "tool_result") == int(not enabled)
            restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
            restored.load_snapshot(json.loads(json.dumps(context.export_snapshot())))
            journal = ExecutionJournal("schedule-test", base_dir=tmp_path / "journals")
            recovered = ContextBuilder(llm=adapter, workspace_root=tmp_path)
            recovered.load_snapshot({"history": journal.reconstruct_history()})
            if stream == "cancel":
                # A fresh interpreter has no journal caches or live provider session.
                await adapter.aclose()
                process = await asyncio.create_subprocess_exec(
                    sys.executable, "-B", "-c",
                    "import asyncio, sys; from pathlib import Path; "
                    "from backend.tests.responses.test_responses_ordered_tool_replay import _resume_from_disk; "
                    "asyncio.run(_resume_from_disk(Path(sys.argv[1]), sys.argv[2], sys.argv[3] == 'True'))",
                    str(tmp_path), settings.base_url, str(enabled), cwd=Path(__file__).resolve().parents[3],
                )
                try:
                    assert await asyncio.wait_for(process.wait(), timeout=20) == 0
                finally:
                    if process.returncode is None:
                        process.kill()
                        await process.wait()
            assert len(endpoint.requests) == 2
            for replay in (endpoint.requests[1].body["input"], adapter._build_responses_input(restored._history),
                           adapter._build_responses_input(recovered._history)):
                paired = [i for i in replay if i.get("call_id") == "call-1"]
                assert paired[:2] == output
                assert [i["type"] for i in paired[2:]] == [
                    "tool_search_output" if i is search else "function_call_output" for i in output]
                results = paired[2 if search_first else 3]["tools"]
                assert bool(results) == enabled
                assert results == expected
                assert "inspect finished" in paired[3 if search_first else 2]["output"]
        finally:
            await adapter.aclose()
