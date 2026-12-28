"""Goal control output stays inspectable without becoming transcript activity."""
from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import routes_chat
from backend.artifact.store import ArtifactStore
from backend.agent.diagnostic_store import DiagnosticPayloadStore
from backend.agent.query_engine import QueryEngine
from backend.agent.run_context import RunContext
from backend.agent.runtime import default_runtime
from backend.config import AgentSettings, AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent, ToolCallStartEvent
from backend.tests.agents.test_agent_runner_done_fallback import _run_session_scenario
from backend.tests.scheduler.test_goal_websocket_lifecycle import _PayloadSession, drain
from backend.tools.code_execution import ToolExecTool, ToolWaitTool
from backend.tools.goal_tools import GoalTool
from backend.tools.read_file import ReadFileTool
from backend.ws.conversation_stream import frozen_stream_pages, public_thread_payload
from backend.ws.handler import WebSocketSession


GOAL_NAMES = {"get_goal", "create_goal", "update_goal"}
OBJECTIVE = "Complete the explicitly requested local goal"


class GoalProjectionSession(_PayloadSession):
    send_event = WebSocketSession.send_event
    _build_ws_payload = WebSocketSession._build_ws_payload
    _publish_stream_projection = WebSocketSession._publish_stream_projection
    _run_notification_hook_for_event = WebSocketSession._run_notification_hook_for_event

    def __init__(self, tmp_path, events):
        super().__init__(tmp_path, events)
        self.diagnostic_store = DiagnosticPayloadStore()
        self._notification_hook_tasks = set()
        self.permission_context = self.permission_checker.build_context(mode="bypass")


class GoalProjectionModel(LLMAdapter):
    def __init__(self, mode, calls):
        self.mode = mode
        self.calls = calls
        self.requests = []
        self.resume = None
        self.resumed = []
        self._settings = LLMSettings(api_key="offline", tool_mode=mode)

    async def simple_chat(self, messages, *, max_tokens=None):
        raise AssertionError("Goal projection requires no auxiliary model calls")

    async def stream_chat(self, messages, tools=None, metadata=None):
        self.requests.append((deepcopy(messages), deepcopy(tools)))
        if len(self.requests) == 1:
            if self.mode == "direct":
                calls = self.calls
            else:
                code = "text(ALL_TOOLS.filter(t=>['get_goal','create_goal','update_goal'].includes(t.name)).map(t=>t.name).sort());"
                for call in self.calls:
                    code += f"text(await tools.{call.name}({json.dumps(call.arguments)}));"
                calls = [ToolCallEvent(id="goal-code-parent", name="tool_exec", arguments={"code": code})]
            for call in calls:
                yield StreamEvent(type=StreamEventType.TOOL_CALL_START,
                    tool_call_start=ToolCallStartEvent(id=call.id, name=call.name))
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=calls, tool_calls_committed=True)
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls")
        else:
            self.resumed = self.resume()
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK,
                content="The actual goal is complete; the unrelated file error was retained.", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")


@pytest.mark.parametrize("mode", ["direct", "code_mode_only"])
def test_goal_control_outputs_keep_live_history_and_code_mode_contracts(tmp_path, monkeypatch, mode):
    calls = [
        ToolCallEvent(id="missing-update", name="update_goal", arguments={"status": "complete"}),
        ToolCallEvent(id="empty-get", name="get_goal", arguments={}),
        ToolCallEvent(id="created", name="create_goal", arguments={"objective": OBJECTIVE}),
        ToolCallEvent(id="active-get", name="get_goal", arguments={}),
        ToolCallEvent(id="duplicate-create", name="create_goal", arguments={"objective": "A second unfinished goal"}),
        ToolCallEvent(id="paused", name="update_goal", arguments={"status": "paused"}),
        ToolCallEvent(id="completed", name="update_goal", arguments={"status": "complete"}),
        ToolCallEvent(id="ordinary-failure", name="read_file", arguments={"file_path": str(tmp_path / "missing.txt")}),
    ]
    model = GoalProjectionModel(mode, calls)
    config = AppConfig(llm=model._settings, agent=AgentSettings(code_mode_only=mode == "code_mode_only",
        stream_max_attempts=0, max_iterations=4))
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda **kwargs: config)
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["goal-projection"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda *args, **kwargs: model)
    events = []
    session = GoalProjectionSession(tmp_path, events)
    session.config = config
    session.query_engine = QueryEngine()
    model.resume = lambda: frozen_stream_pages(session.active_conversation_id,
        session._conversation_streams[session.active_conversation_id])
    for name in GOAL_NAMES:
        session.tool_registry.register(GoalTool(name, config))
    for tool in (ToolExecTool(), ToolWaitTool(), ReadFileTool(session.artifact_store)):
        session.tool_registry.register(tool)
    owner = RunContext()

    async def scenario():
        await session._run_agent_locked(
            "Explicitly create this goal, test the retained errors, pause it, then complete it.",
            conversation_id=session.active_conversation_id,
            metadata={"agent_runtime": default_runtime(), "assistant_message_id": "assistant-goal-projection",
                "user_message_id": "user-goal-projection"}, run_context=owner)
        await drain(session)
        if session._notification_hook_tasks:
            await asyncio.gather(*session._notification_hook_tasks)
    _run_session_scenario(session, scenario())

    assert len(model.requests) == 2, [event for event in events if event["type"] in {"error", "done"}]
    assert any(event["type"] == "done" and event["status"] == "completed" for event in events)
    starts = [event for event in events if event["type"] == "tool_call" and event["name"] in GOAL_NAMES
        and not event.get("streaming_announcement")]
    assert len(starts) == 7
    goal_ids = {event["id"] for event in starts}
    goal_events = [event for event in events if event["type"] in {"tool_call", "tool_result"} and event["id"] in goal_ids]
    assert all(event["visibility"] == "debug" and not event.get("private_model_only") for event in goal_events)
    assert all(public_thread_payload(event) is None for event in goal_events)
    results = [event for event in goal_events if event["type"] == "tool_result"]
    assert len(results) == 7
    failed = [event for event in results if event["is_error"]]
    assert len(failed) == 2
    assert any("No goal exists" in event["summary"] for event in failed)
    assert any("unfinished goal" in event["summary"] for event in failed)
    updates = [event for event in events if event["type"] == "goal.updated" and event.get("source") in GOAL_NAMES]
    assert [event["goal"]["status"] for event in updates] == ["active", "paused", "complete"]
    assert all(public_thread_payload(event)["goal"] == event["goal"] for event in updates)
    assert all(event["goal"]["text"] == OBJECTIVE for event in updates)
    ordinary = next(event for event in events if event["type"] == "tool_call" and event["name"] == "read_file")
    ordinary_result = next(event for event in events if event["type"] == "tool_result" and event["id"] == ordinary["id"])
    assert ordinary_result["is_error"] and ordinary_result["visibility"] == "timeline"
    assert public_thread_payload(ordinary_result) is not None

    cold = ConversationRepository(session.conversation_repo._base_dir)
    restored = cold.get_conversation(session.active_conversation_id)
    assert restored.goal["status"] == "complete" and restored.goal["text"] == OBJECTIVE
    public = cold.get_transcript_page(restored.id)
    restored_calls = [block["record"] for message in public["transcript"] for block in message.get("blocks", [])
        if block["type"] == "tool_call"]
    restored_goals = [call for call in restored_calls if call["name"] in GOAL_NAMES]
    assert len(restored_goals) == 7
    assert all(call["visibility"] == "debug" for call in restored_goals)
    assert sum(call["status"] == "failed" for call in restored_goals) == 2
    resumed_goals = [call for event in model.resumed for call in event.data["tool_states"] if call["name"] in GOAL_NAMES]
    assert len(resumed_goals) == 7 and all(call["visibility"] == "debug" for call in resumed_goals)
    journal = owner.execution_journal.read_events()
    journal_results = [event.payload for event in journal if event.event_type == "tool_result" and event.payload.get("tool_name") in GOAL_NAMES]
    assert len(journal_results) == 7
    assert all(event["visibility"] == "debug" for event in journal_results)
    assert any("unfinished goal" in event["content"] for event in journal_results)
    assert not owner.execution_journal.unresolved_tool_uses()
    model_outputs = [message for message in model.requests[-1][0] if message.role == "tool"]
    model_text = "\n".join(message.content for message in model_outputs)
    assert "unfinished goal" in model_text and "No goal exists" in model_text and OBJECTIVE in model_text
    if mode == "direct":
        exposed = {tool["function"]["name"] for tool in model.requests[0][1]}
        assert GOAL_NAMES <= exposed
        call_outputs = [m for m in model_outputs if m.tool_call_id]
        standalone_outputs = [m for m in model_outputs if not m.tool_call_id]
        assert len(call_outputs) == 8
        assert len(standalone_outputs) == 1
        assert standalone_outputs[0].content_kind == "additional_context.tool_output"
        assert standalone_outputs[0].name == "additional_context_goal_objective"
        assert standalone_outputs[0].content == OBJECTIVE
        assert all(event.get("call_source", {"kind": "direct"})["kind"] == "direct" for event in goal_events)
    else:
        assert all(event["call_source"]["kind"] == "code_mode" for event in goal_events)
        report = json.loads(model_outputs[0].content)
        assert json.loads(report["output"][0]) == sorted(GOAL_NAMES)


def test_older_goal_rows_use_the_current_owner_on_rest_pages_without_rewriting_history(tmp_path, monkeypatch):
    repository = ConversationRepository(tmp_path / "conversations")
    blocks = [{"type": "tool_call", "record": {"id": f"goal-{index}", "name": sorted(GOAL_NAMES)[index % 3],
        "args": {"objective": OBJECTIVE}, "status": "failed" if index % 2 else "success", "visibility": "timeline",
        "summary": f"Original retained goal output {index}"}} for index in range(48)]
    public_records = [
        {"id": "mcp-qualified", "name": "mcp__fixture__create_goal"},
        {"id": "mcp-namespace", "name": "create_goal", "namespace": "mcp__fixture"},
        {"id": "client-namespace", "name": "update_goal", "namespace": "client"},
        {"id": "ordinary-file", "name": "read_file"},
    ]
    blocks.extend({"type": "tool_call", "record": {**record, "args": {}, "status": "failed",
        "visibility": "timeline", "summary": "Actual unrelated error"}} for record in public_records)
    original = {"id": "old-answer", "role": "assistant", "content": "Original final answer",
        "terminal_status": "completed", "blocks": blocks}
    context = {"history": [{"role": "tool", "tool_call_id": "goal-1", "name": "get_goal",
        "content": "Original private provider output"}]}
    # Write the exact old projection through the real repository, then change
    # only the code-owned rendering contract as an application update would.
    with monkeypatch.context() as previous_version:
        previous_version.setattr(GoalTool, "projection_visibility", "timeline")
        previous_version.setattr(GoalTool, "projection_failure_visibility", "timeline")
        saved = repository.create_conversation(transcript=[original], context_snapshot=context)
        original_transcript = deepcopy(saved.transcript)
    old_disk = {path: path.read_bytes() for path in repository._base_dir.rglob("*") if path.is_file()}
    cold = ConversationRepository(repository._base_dir)
    raw = cold.get_conversation(saved.id)
    raw_transcript = deepcopy(raw.transcript)
    raw_context = deepcopy(raw.context_snapshot)
    assert all(block["record"]["visibility"] == "timeline" for block in original_transcript[0]["blocks"])
    assert raw_context == context
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    session = SimpleNamespace(conversation_repo=cold, artifact_store=artifacts)
    monkeypatch.setattr(routes_chat._state.ws_manager, "get_session", lambda session_id: session)
    app = FastAPI()
    app.include_router(routes_chat.router)
    try:
        with TestClient(app) as client:
            response = client.get(f"/api/conversations/{saved.id}/messages", params={"session_id": "goal-history"})
            assert response.status_code == 200, response.text
            page = response.json()["transcript"][0]
            records = [block["record"] for block in page["blocks"] if block["type"] == "tool_call"]
            earlier = client.get(f"/api/conversations/{saved.id}/messages/old-answer/tools", params={
                "session_id": "goal-history", "before": page["tool_page"]["before"], "revision": page["tool_page"]["revision"]})
            assert earlier.status_code == 200, earlier.text
            records += [block["record"] for block in earlier.json()["blocks"]]
        assert len(records) == len(blocks)
        goals = [record for record in records if record["id"].startswith("goal-")]
        assert len(goals) == 48 and all(record["visibility"] == "debug" for record in goals)
        assert {record["summary"] for record in goals} == {f"Original retained goal output {index}" for index in range(48)}
        assert sum(record["status"] == "failed" for record in goals) == 24
        others = [record for record in records if not record["id"].startswith("goal-")]
        assert len(others) == 4 and all(record["visibility"] == "timeline" for record in others)
        assert next(record for record in others if record["id"] == "mcp-namespace")["namespace"] == "mcp__fixture"
        assert raw.transcript == raw_transcript and raw.context_snapshot == raw_context
        assert all(path.read_bytes() == value for path, value in old_disk.items())
        restored = ConversationRepository(repository._base_dir).get_conversation(saved.id)
        assert restored.transcript == raw_transcript and restored.context_snapshot == raw_context
    finally:
        artifacts.shutdown()
