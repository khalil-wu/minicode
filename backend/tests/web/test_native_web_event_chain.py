"""Native HTTP results retain source extension fields through every history owner."""
from __future__ import annotations

import asyncio
from copy import deepcopy

import httpx
import pytest

from backend.agent.execution_journal import ExecutionJournal
from backend.agent.message import AgentEvent
from backend.agent.turn_state import AgentTurnState
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import ActiveTurn, build_v2_tool_item, run_thread_turn
from backend.conversations.repository import ConversationRepository
from backend.llm.base import ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.tests.code_execution.test_code_execution import ScriptModel, run_model
from backend.tests.web.test_source_web_search_chain import config_and_model
from backend.tools.native_web_search import source_web_search_details
from backend.ws.stream_state import apply_stream_event, create_stream_state


@pytest.mark.parametrize("commands,action,query", [
    ({"search_query": [{"q": "one"}], "image_query": [{"q": "ignored"}]}, {"type": "search", "query": "one", "queries": None}, "one"),
    ({"search_query": [{"q": "first"}, {"q": "second"}]}, {"type": "search", "query": None, "queries": ["first", "second"]}, "first ..."),
    ({"search_query": [], "literature_search_query": [{"q": "paper"}]}, {"type": "search", "query": "paper", "queries": None}, "paper"),
    ({"image_query": [{"q": "picture"}]}, {"type": "search", "query": "picture", "queries": None}, "picture"),
    ({"open": [{"ref_id": "https://source.test/path"}]}, {"type": "openPage", "url": "https://source.test/path"}, "https://source.test/path"),
    ({"open": [{"ref_id": "turn0search0"}, {"ref_id": "https://ignored.test"}]}, {"type": "other"}, ""),
    ({"open": [{"ref_id": "turn0search0"}], "find": [{"ref_id": "turn0search1", "pattern": "needle"}]}, {"type": "findInPage", "url": None, "pattern": "needle"}, "'needle'"),
    ({"find": [{"ref_id": "https://source.test", "pattern": "needle"}]}, {"type": "findInPage", "url": "https://source.test", "pattern": "needle"}, "'needle' in https://source.test"),
    ({"weather": [{"location": "Shanghai"}]}, {"type": "other"}, ""),
])
def test_source_action_priority_and_null_fields(commands, action, query):
    assert source_web_search_details(commands) == {"query": query, "action": action, "results": None}
    assert build_v2_tool_item("call", "web__run", commands) == {
        "id": "call", "type": "webSearch", "query": "", "action": None, "results": None}
    assert build_v2_tool_item("call", "web__run", commands, status="completed") == {
        "id": "call", "type": "webSearch", "query": query, "action": action, "results": None}


@pytest.mark.asyncio
@pytest.mark.parametrize("fails", [False, True])
async def test_native_factory_http_completion_journal_rpc_and_cold_history(tmp_path, monkeypatch, fails):
    from dataclasses import replace

    config, definition = config_and_model(lite=True)
    if fails:
        config = replace(config, llm=replace(config.llm, request_max_retries=0))
    commands = {"search_query": [{"q": "one"}, {"q": "two"}]}
    results = [{"type": "text_result", "url": "https://source.test/page", "title": " Actual title "},
        {"type": "future_result", "unknown": [None, 42, {"opaque": "x" * 60000}]}]
    requests = []
    def respond(request):
        requests.append(request)
        return httpx.Response(503, text="source failed") if fails else httpx.Response(200,
            json={"output": "Model-only text https://decoy.test", "results": results})
    client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
    adapter = OpenAIAdapter(config.llm, http_client=client)
    model = ScriptModel("", first_call=ToolCallEvent(id="source-call", name="web__run", arguments=commands))
    model._settings = config.llm
    model.standalone_web_search = adapter.standalone_web_search
    try:
        state, builder, journal, events, _ = await run_model(tmp_path / "runtime", model,
            model_info=definition, canonical_registry=True)
    finally:
        await adapter.aclose()
        await client.aclose()
    assert len(requests) == 1 and requests[0].url.path == "/v1/alpha/search"
    completed = next(event for event in events if event.type == "tool_result" and event.data["id"] == "source-call")
    expected = source_web_search_details(commands, None if fails else results)
    assert completed.data["native_web_search"] == expected
    assert completed.data["is_error"] is fails
    committed = next(call for call in state.tool_calls if call.tool_call_id == "source-call")
    assert committed.result_payload["native_web_search"] == expected
    cold_journal = ExecutionJournal(journal.agent_id, base_dir=journal.base_dir)
    result_events = [event for event in cold_journal.read_events() if event.event_type == "tool_result"]
    assert result_events[0].payload["native_web_search"] == expected
    assert "future_result" not in builder._history[-2].content

    public = AgentTurnState(now_ms=lambda: 1000)
    streams = {"conversation": create_stream_state("conversation", "assistant")}
    for event in events:
        if event.type == "tool_call": public.record_tool_call(event.data)
        elif event.type == "tool_result": public.record_tool_result(event.data)
        apply_stream_event(streams, "conversation", event.type, event.data)
    assert public.finalize(terminal_status="completed").tool_calls[0]["webSearch"] == expected
    assert streams["conversation"]["tool_calls"]["source-call"]["webSearch"] == expected

    class SDK:
        async def query(self, prompt, **kwargs):
            for event in events: yield event
        async def aclose(self): pass
    class RPC:
        def __init__(self): self.events = []
        async def notify(self, method, params): self.events.append((method, deepcopy(params)))
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(base_dir=tmp_path / "repository")
    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda _: object())
    rpc = RPC()
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)
    monkeypatch.setattr("backend.sdk.create_session", lambda **_: SDK())
    thread_id = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
    await run_thread_turn(session=rpc, service=service, thread_id=thread_id, turn_id="source-turn",
        params={"input": [{"type": "text", "text": "Research"}]},
        active_turn=ActiveTurn(thread_id, "source-turn", asyncio.Event()))
    started = [params["item"] for method, params in rpc.events if method == "item/started" and params["item"]["type"] == "webSearch"]
    finished = [params["item"] for method, params in rpc.events if method == "item/completed" and params["item"]["type"] == "webSearch"]
    assert len(started) == len(finished) == 1
    fields = ("id", "type", "query", "action", "results")
    assert {key: started[0][key] for key in fields} == {"id": "source-call", "type": "webSearch", "query": "", "action": None, "results": None}
    assert {key: finished[0][key] for key in fields} == {"id": "source-call", "type": "webSearch", **expected}
    restored = (await service.handle_thread_read({"threadId": thread_id, "includeTurns": True}, rpc))["thread"]["turns"]
    restored_search = next(item for item in restored[0]["items"] if item["type"] == "webSearch")
    assert {key: restored_search[key] for key in fields} == {key: finished[0][key] for key in fields}
    assert repository.get_conversation(thread_id).transcript[-1]["tool_calls"][0]["webSearch"] == expected
