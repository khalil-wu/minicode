from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent import tool_result_persistence as persistence
from backend.agent.content_projection import normalise_content
from backend.agent.context import ContextBuilder
from backend.agent.diagnostic_store import DiagnosticPayloadStore
from backend.agent.provider_completion import ProviderCompletionCoordinator
from backend.agent.public_projection import project_public_usage, project_public_subagent_result
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.agent.stream_attempt import StreamAttemptState
from backend.agent.tool_execution import store_result
from backend.agent.turn_kernel import TurnKernel
from backend.config import AppConfig, LLMSettings, TokenBudget
from backend.llm.base import StreamEvent, StreamEventType, ToolCallEvent, UsageInfo
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.base import ToolResult


class _UnavailableArtifactStore:
    def save(self, **kwargs):
        raise OSError("fixture artifact publication failed")


@pytest.mark.parametrize("line_count", [2_001, 10_000])
def test_full_completed_output_survives_history_truncation_and_journal_reload(tmp_path, monkeypatch, line_count):
    from backend.agent.execution_journal import ExecutionJournal

    monkeypatch.setattr(persistence, "TOOL_RESULT_DATA_DIR", tmp_path / "tool-results")
    context = ToolExecutionContext(permission=PermissionContext(conversation_id="conv-owner", workspace_root=tmp_path),
        conversation_id="conv-owner", workspace_root=tmp_path, artifact_store=_UnavailableArtifactStore())
    state = AgentState(user_message="inspect")
    builder = ContextBuilder(token_budget=TokenBudget(total=200_000, response_reserve=1000))
    call = ToolCallEvent(id="call-full-output", name="fixture", arguments={})
    builder.append_user("inspect")
    builder.append_assistant_tool_calls([call])
    raw = "PREFIX\n" + "complete-line\n" * line_count + "FULL_OUTPUT_TAIL_MARKER"
    event = store_result(call, ToolResult(content=raw), builder, state, tool_ctx=context)
    assert event.data["summary"] == raw
    assert not event.data.get("artifact_id") and not event.data.get("limitation")
    assert raw in state.tool_calls[-1].tool_output
    live = builder._history[-1].content
    assert "chars truncated" in live and "PREFIX" in live and "FULL_OUTPUT_TAIL_MARKER" in live
    assert "read_artifact" not in live and "persisted-output" not in live
    assert not (tmp_path / "tool-results").exists()
    journal = ExecutionJournal("full-output", base_dir=tmp_path / "journal")
    journal.append_tool_result(event.data, tool_name=call.name)
    replay = ExecutionJournal("full-output", base_dir=tmp_path / "journal").read_events()
    assert replay[-1].payload["content"] == raw
    restored = ContextBuilder(token_budget=TokenBudget(total=200_000, response_reserve=1000))
    restored.load_snapshot(builder.export_snapshot())
    assert restored._history[-1].content == live


@pytest.mark.parametrize("policy_source", ["issuing", "configured", "adapter"])
@pytest.mark.parametrize("mode", ["bytes", "tokens"])
@pytest.mark.parametrize("native", [False, True])
def test_captured_model_policy_bounds_utf8_history_and_preserves_original_journal(tmp_path, policy_source, mode, native):
    import math
    import re

    from backend.agent.execution_journal import ExecutionJournal
    from backend.agent.model_execution import ModelExecutionSnapshot
    from backend.agent.query_journal import QueryJournalRecorder
    from backend.llm.anthropic_adapter import AnthropicAdapter
    from backend.llm.openai_adapter import _openai_chat_messages
    from backend.llm.provider_contracts import ModelDefinition
    from backend.llm.responses_input import _responses_function_call_output_item

    policy = {"mode": mode, "limit": 81}
    stale_policy = {"mode": "bytes", "limit": 5}
    info = ModelDefinition(provider="custom", id="issuing", name="Issuing model", api="openai-responses",
        base_url="http://fixture.invalid", truncation_policy=policy)
    settings = LLMSettings(api_key="fixture", truncation_policy=policy if policy_source == "adapter" else stale_policy)
    adapter = SimpleNamespace(_settings=settings)
    builder = ContextBuilder(llm=adapter, workspace_root=tmp_path)
    context = ToolExecutionContext(permission=PermissionContext(conversation_id="budget-owner"), conversation_id="budget-owner")
    if policy_source == "issuing":
        context.model_execution = ModelExecutionSnapshot(config=AppConfig(llm=settings), llm=adapter,
            provider="custom", model="issuing", model_info=info)
        builder.bind_tool_context(context)
        builder._context_window_model_info = ModelDefinition(provider="custom", id="next", name="Next model",
            api="openai-responses", base_url="http://fixture.invalid", truncation_policy=stale_policy)
    elif policy_source == "configured":
        builder._context_window_model_info = info
    state = AgentState(user_message="inspect", conversation_id="budget-owner")
    call = ToolCallEvent(id="policy-call", name="fixture", arguments={})
    builder.append_assistant_tool_calls([call])
    original = "开始😀" + "中文😀résumé" * 300 + "结束😀"
    result = ToolResult(content=original, native_tool_output=original if native else None)
    event = store_result(call, result, builder, state, tool_ctx=context)
    live = builder._history[-1]
    projected = live.content
    assert projected.startswith("开始😀") and projected.endswith("结束😀")
    marker = re.search(r"…\d+ (?:chars|tokens) truncated…", projected)
    assert marker is not None and "\ufffd" not in projected
    kept = projected[:marker.start()] + projected[marker.end():]
    byte_limit = math.ceil(81 * 1.2) * (4 if mode == "tokens" else 1)
    assert byte_limit - 6 <= len(kept.encode("utf-8")) <= byte_limit
    assert event.data["summary"] == original and result.content == original
    assert _responses_function_call_output_item(live)["output"] == projected
    assert _openai_chat_messages([live])[0]["content"] == projected
    _, messages = AnthropicAdapter._convert_messages([live])
    assert next(block for row in messages for block in row["content"] if block["type"] == "tool_result")["content"] == projected

    journal = ExecutionJournal("policy", base_dir=tmp_path / "journal")
    recorder = QueryJournalRecorder(journal=journal, metadata={}, state=state, context_builder=builder,
        turn_kernel=None, conversation_id="budget-owner", tool_names={call.id: call.name})
    journal.append_tool_use({"id": call.id, "name": call.name, "args": {}})
    recorder.record_event(event)
    cold = ExecutionJournal("policy", base_dir=tmp_path / "journal")
    completed = cold.read_events()[-1].payload
    assert completed["content"] == original and completed["model_content"] == projected
    if native:
        assert completed["native_tool_output"] == original
        assert completed["model_native_tool_output"] == projected
    replay = next(message for message in cold.reconstruct_history() if message["role"] == "tool")
    assert replay["content"] == projected
    if native:
        assert replay["native_tool_output"] == projected


def test_native_media_original_and_bounded_replay_stay_separate(tmp_path):
    from copy import deepcopy

    from backend.agent.execution_journal import ExecutionJournal
    from backend.agent.query_journal import QueryJournalRecorder

    settings = LLMSettings(api_key="fixture", truncation_policy={"mode": "bytes", "limit": 20})
    builder = ContextBuilder(llm=SimpleNamespace(_settings=settings))
    call = ToolCallEvent(id="media-call", name="fixture", arguments={})
    builder.append_assistant_tool_calls([call])
    original = [{"type": "input_text", "text": "start" + "long text" * 1000 + "end"},
        {"type": "input_image", "image_url": "data:image/png;base64,AA==", "detail": "high"},
        {"type": "input_text", "text": "second complete text"}]
    immutable = deepcopy(original)
    state = AgentState(user_message="inspect")
    event = store_result(call, ToolResult(content="UI display", native_tool_output=original), builder, state)
    bounded = builder._history[-1].native_tool_output
    assert original == immutable and bounded != original
    assert bounded[0]["text"].startswith("start") and bounded[0]["text"].endswith("end")
    assert bounded[1] == original[1] and bounded[2]["text"] == "[omitted 1 text items ...]"
    assert event.data["summary"] == "UI display"
    journal = ExecutionJournal("media", base_dir=tmp_path)
    journal.append_tool_use({"id": call.id, "name": call.name, "args": {}})
    QueryJournalRecorder(journal=journal, metadata={}, state=state, context_builder=builder,
        turn_kernel=None, conversation_id="", tool_names={call.id: call.name}).record_event(event)
    cold = ExecutionJournal("media", base_dir=tmp_path)
    payload = cold.read_events()[-1].payload
    assert payload["native_tool_output"] == immutable and payload["model_native_tool_output"] == bounded
    assert next(message for message in cold.reconstruct_history() if message["role"] == "tool")["native_tool_output"] == bounded


def test_tool_result_directory_failure_uses_the_existing_preserve_inline_contract(tmp_path, monkeypatch):
    monkeypatch.setattr(persistence, "TOOL_RESULT_DATA_DIR", tmp_path / "tool-results")
    mkdir = Path.mkdir

    def unavailable(path, *args, **kwargs):
        if path == persistence.TOOL_RESULT_DATA_DIR:
            raise PermissionError("fixture directory is read-only")
        return mkdir(path, *args, **kwargs)

    monkeypatch.setattr(Path, "mkdir", unavailable)
    raw = "output\n" * 10000
    assert persistence.try_persist_tool_result(raw, "call-directory", "fixture") == raw
    assert not persistence.TOOL_RESULT_DATA_DIR.exists()


@pytest.mark.asyncio
async def test_provider_diagnostics_keep_run_and_conversation_owners_and_reduced_references(tmp_path):
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm")
    store = DiagnosticPayloadStore()
    produced = []
    for run_id, conversation_id in [("run-one", "conv-one"), ("run-two", "conv-one"), ("run-three", "conv-two")]:
        state = AgentState(user_message="inspect", conversation_id=conversation_id)
        kernel = TurnKernel.create(
            metadata={"run_id": run_id}, state=state, budget=TokenBudget(), task_id="", session_id="session",
            emit_event=None, initial_user_message="inspect", run_context=RunContext(agent_runtime=runtime),
        )
        coordinator = ProviderCompletionCoordinator(settings=SimpleNamespace(), state=state, turn_kernel=kernel, prompt_cache_tracking_source="audit", turn_started_at=0, turn_start_tool_call_count=0)
        stream = StreamAttemptState()
        completion = await coordinator.settle(
            StreamEvent(type=StreamEventType.DONE, usage=UsageInfo(), raw={"provider": "fixture", "model": run_id, "trace_id": "external-stale-id", "request_id": "vendor-request-id"}),
            stream_state=stream, provider_attempt=None, prompt_cache_safe_params={}, iteration_id="iter:1", iteration_limit=10, tool_batch_count=0,
        )
        trace = next(event for event in completion.events if event.type == "inspector.update")
        trace_id = trace.data["target_id"]
        assert trace_id == f"{run_id}:iter:1:provider:1"
        assert stream.raw_done["trace_id"] == trace_id
        assert stream.raw_done["request_id"] == "vendor-request-id"
        store.put("provider", trace_id, trace.data["payload"], conversation_id=conversation_id)
        reduced = store.put("provider", stream.raw_done["trace_id"], {"trace_id": trace_id, "model": run_id}, conversation_id=conversation_id)
        assert reduced["diagnostics_ref"] == f"provider:{trace_id}"
        produced.append((trace_id, run_id, conversation_id))
    for trace_id, run_id, conversation_id in produced:
        loaded = store.get("provider", trace_id)
        assert loaded.conversation_id == conversation_id and loaded.payload["model"] == run_id
    store.share_for_conversation("conv-one", "conv-fork")
    store.delete_for_conversation("conv-one")
    assert store.get("provider", produced[0][0]).conversation_ids == ("conv-fork",)
    assert store.get("provider", produced[2][0]).conversation_ids == ("conv-two",)


def test_content_and_public_result_boundaries_keep_text_zero_and_drop_runtime_fences():
    assert normalise_content([{"type": "text", "text": 0}]) == "0"
    usage = project_public_usage({"input_tokens": 0, "cost_usd": 0.0, "request_body": {"secret": "private"}})
    assert usage == {"input_tokens": 0, "cost_usd": 0.0}
    projected = project_public_subagent_result({"content": "done", "owner_nonce": "private", "usage": usage})
    assert projected["content"] == "done" and projected["usage"] == usage and "owner_nonce" not in projected
