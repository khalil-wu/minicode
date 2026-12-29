"""Real V2 results keep their native body through storage and Responses replay."""
from __future__ import annotations

from dataclasses import replace
import json

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import ExecutionJournal
from backend.agent.message import AgentEvent
from backend.agent.query_journal import QueryJournalRecorder
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.agent.tool_execution import run_tool_with_timeout, store_result
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import ToolExecutionContext
from backend.tests.config.test_source_v2_configuration_chain import v2_case
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["spawn_agent", "spawn_error", "list_agents", "wait_agent", "interrupt_agent", "send_message", "followup_task"])
async def test_actual_v2_receipt_keeps_json_or_empty_body_with_real_timing_and_cold_replay(tmp_path, name):
    config, registry, snapshot, policy = v2_case(tmp_path)

    class Model(LLMAdapter):
        _settings = config.llm

        async def stream_chat(self, messages, tools=None, metadata=None):
            yield StreamEvent(StreamEventType.TEXT_CHUNK, content="Actual child completed.", phase="final_answer")
            yield StreamEvent(StreamEventType.DONE, finish_reason="stop")

        async def simple_chat(self, messages, *, max_tokens=None):
            return ""

        def model_id(self):
            return self._settings.model

        def supported_reasoning_efforts(self):
            return ("off",)

        def current_reasoning_effort(self):
            return "off"

    model = Model()
    snapshot = replace(snapshot, llm=model)
    runtime = AgentRuntime(swarm_store_dir=tmp_path / "swarm", enable_lease_heartbeat=False)
    runtime.start_run(run_id="parent", session_id="session", conversation_id="conversation")
    builder = ContextBuilder()
    builder.append_user("Run the actual collaboration operation.")
    state = AgentState(user_message="Inspect", conversation_id="conversation")
    journal = ExecutionJournal("parent", base_dir=tmp_path / "journals")
    recorder = QueryJournalRecorder(journal, {"run_id": "parent", "turn_id": "parent"}, state,
        builder, None, "conversation")
    recorder.record_turn_started()
    checker = PermissionChecker(config.permissions, workspace_root=tmp_path)
    context = ToolExecutionContext(permission=checker.build_context(mode="bypass"), permission_checker=checker,
        workspace_root=tmp_path, session_id="session", conversation_id="conversation", llm=model,
        model_execution=snapshot, tool_registry=registry, run_context=RunContext(agent_runtime=runtime,
            model_execution=snapshot, context_builder=builder, multi_agent_version="v2"),
        metadata={"run_id": "parent", ACTIVE_TOOLSET_POLICY_METADATA_KEY: policy})
    adapter = OpenAIAdapter(config.llm)
    spawn = ToolCallEvent("spawn", "spawn_agent", {"task_name": "worker", "message": "Complete this actual child.", "fork_turns": "none"},
        native_namespace="collaboration", native_name="spawn_agent", encrypted_function_args=[])
    try:
        started = await run_tool_with_timeout(spawn, registry, context)
        assert not started.is_error, started.content
        child_id = started.runtime_metadata["subagent_id"]
        await runtime.wait_for_subagent_execution(child_id)
        assert runtime.get_subagent(child_id).status == "completed"
        if name == "spawn_agent":
            call, result = spawn, started
        elif name == "spawn_error":
            call = replace(spawn, id="duplicate")
            result = await run_tool_with_timeout(call, registry, context)
            assert result.is_error
            assert result.content.startswith("Agent path ") and "already owned" in result.content
            assert result.status == "blocked" and result.result_kind == "subagent"
        else:
            args = {"list_agents": {}, "wait_agent": {"timeout_ms": 0},
                "interrupt_agent": {"target": "/root/worker"},
                "send_message": {"target": "/root/worker", "message": "Actual queued detail."},
                "followup_task": {"target": "/root/worker", "message": "Complete the actual next turn."}}[name]
            call = ToolCallEvent("receipt", name, args, native_namespace="collaboration", native_name=name,
                encrypted_function_args=[] if name in {"send_message", "followup_task"} else None)
            result = await run_tool_with_timeout(call, registry, context)
        if name != "spawn_error":
            assert not result.is_error, result.content
        builder.append_assistant_tool_calls([call])
        event = store_result(call, result, builder, state, tool_ctx=context)
        assert event.data["duration_ms"] == result.duration_ms
        assert isinstance(result.duration_ms, int) and result.duration_ms >= 0
        recorder.record_event(AgentEvent("tool_call", {"id": call.id, "name": call.name, "args": call.arguments}))
        recorder.record_event(event)
        recorder.record_terminal_intent(AgentEvent.done(status="completed"))
        cold_journal = ExecutionJournal("parent", base_dir=tmp_path / "journals")
        cold = ContextBuilder()
        cold.load_snapshot(cold_journal.reconstruct_context_snapshot())
        assert cold._history == builder._history
        for retained in (builder, cold):
            receipt, = [item for item in adapter._build_responses_input(retained._history)
                if item.get("type") == "function_call_output" and item["call_id"] == call.id]
            expected = "agent path `/root/worker` already exists" if name == "spawn_error" else result.content
            assert receipt == {"type": "function_call_output", "call_id": call.id, "output": expected}
            if name == "spawn_error":
                assert child_id not in receipt["output"]
            if name in {"send_message", "followup_task"}:
                assert receipt["output"] == ""
            elif name != "spawn_error":
                assert isinstance(json.loads(receipt["output"]), dict)
    finally:
        await adapter.aclose()
        await runtime.aclose(release_lease=True)
