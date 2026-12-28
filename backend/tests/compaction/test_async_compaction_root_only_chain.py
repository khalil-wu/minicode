"""Exercise source gating through canonical queries and actual local HTTP.

These queries declare their RunContext identities; the separate runtime audit
uses the real V1/V2 spawn, Guardian and memory consolidation entry points.
The 100K window and 1% threshold are controlled compaction boundaries.
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from copy import deepcopy
from dataclasses import replace
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder, clone_context_builder
from backend.agent.execution_journal import ExecutionJournal
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.rollout_budget import RolloutBudget
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, AppConfig, LLMSettings, TokenBudget
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import FeatureFlags, load_feature_flags
from backend.llm.native_compaction import native_compaction_windows
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse, until
from backend.tools.registry import ToolRegistry


SOURCE_IDENTITIES = {
    "root-background": ({}, {"query_source": "background"}),
    "subagent-flag": ({"is_subagent": True}, {}),
    "subagent-source": ({"session_source": "subagent"}, {}),
    "guardian": ({}, {"internal_session_source": "guardian"}),
    "memory": ({}, {"internal_session_source": "memory_consolidation"}),
}
PROMPT = "Retain the actual source evidence. " * 1600
ANSWER = "The controlled query completed."


@asynccontextmanager
async def canonical_query(tmp_path, *, source, root_only, token_budget=False, background_gate=None):
    compact_requests = []

    async def respond(request, reader, writer):
        compact = any(item.get("type") == "compaction_trigger" for item in request.body["input"])
        if compact:
            compact_requests.append(request)
            item = {"type": "compaction", "encrypted_content": f"actual-checkpoint-{len(compact_requests)}"}
            usage = {"input_tokens": 700, "output_tokens": 30}
        else:
            item = {"type": "message", "id": "actual-final", "role": "assistant", "phase": "final_answer",
                "content": [{"type": "output_text", "text": ANSWER}]}
            usage = {"input_tokens": 7400, "output_tokens": 32}
        events = [{"type": "response.output_item.done", "output_index": 0, "item": item},
            {"type": "response.completed", "response": {"id": f"actual-response-{request.index}",
                "status": "completed", "output": [item], "usage": usage}}]
        await send_sse(writer, events, gate=background_gate if compact else None, reader=reader)

    async with http_endpoint(respond) as endpoint:
        settings = LLMSettings(provider="custom", model="actual-source-query", api_key="fixture",
            base_url=endpoint.url + "/v1", wire_api="responses", context_window=100_000, max_tokens=1024,
            native_compaction=True, tool_mode="direct")
        flags = {"async_compaction": {"enabled": True, "model_async_compact_threshold_percent": 1},
            "token_budget": token_budget, "code_mode_prewarm": False, "memories": False}
        if root_only is not None:
            flags["async_compaction_root_only"] = root_only
        config = AppConfig(llm=settings, agent=AgentSettings(code_mode_only=False, max_iterations=2),
            token_budget=TokenBudget(total=100_000), feature_flags=load_feature_flags({"features": flags}, managed_requirements={}),
            config_layer_stack=ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), {"features": flags}),)))
        adapter = OpenAIAdapter(settings)
        adapter.configure_remote_compaction("v2")
        execution = ModelExecutionSnapshot.capture(config, adapter)
        artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
        registry = ToolRegistry()
        checker = PermissionChecker(config.permissions, workspace_root=tmp_path)
        builder = ContextBuilder(llm=adapter, token_budget=config.token_budget, agent_settings=config.agent,
            workspace_root=tmp_path, include_skill_instructions=False)
        runtime = AgentRuntime(metrics_file=tmp_path / "runtime" / "metrics.jsonl",
            swarm_store_dir=tmp_path / "runtime" / "swarm")
        identity, metadata = SOURCE_IDENTITIES[source]
        journal = ExecutionJournal("actual-source-query", base_dir=tmp_path / "journals")
        run = RunContext(model_execution=execution, active_model_execution=execution,
            agent_runtime=runtime, execution_journal=journal, **identity)
        budget = RolloutBudget()
        metadata = {**metadata, "system_prompt": "Complete the controlled query.", "_rollout_budget": budget}
        session = AgentSession(llm=adapter, tool_registry=registry, artifact_store=artifacts,
            permission_checker=checker, agent_settings=config.agent, token_budget=config.token_budget, context_builder=builder)
        state = AgentState(user_message=PROMPT, workspace_root=tmp_path)
        try:
            events = [event async for event in QueryEngine().submit(QuerySubmission(user_message=PROMPT,
                session=session, state=state, runtime=AgentLoopSessionContext(workspace_root=tmp_path,
                    session_id="actual-source-session", run_context=run, metadata=metadata,
                    permission_context=PermissionContext(mode="bypass"))))]
            assert state.terminal_status == "completed" and state.reply == ANSWER
            assert [event.type for event in events].count("done") == 1
            if background_gate is None:
                await asyncio.gather(*session.async_compaction.pending_tasks())
            else:
                await until(lambda: compact_requests)
            yield SimpleNamespace(builder=builder, run=run, execution=execution, owner=session.async_compaction,
                endpoint=endpoint, compact_requests=compact_requests, budget=budget, journal=journal, metadata=metadata)
        finally:
            if background_gate is not None:
                background_gate.set()
                await asyncio.gather(*session.async_compaction.pending_tasks())
            await session.aclose()
            await runtime.aclose(release_lease=True)
            await adapter.aclose()
            await artifacts.aclose()


def with_root_only(execution):
    flags = FeatureFlags({**execution.config.feature_flags.flags, "async_compaction_root_only": True})
    return replace(execution, config=replace(execution.config, feature_flags=flags))


def assert_background_usage(f):
    records = [event.payload for event in f.journal.read_events()
        if event.payload.get("lifecycle") == "background_compaction_finished"]
    assert len(records) == 1 and records[0]["prepared"]
    assert records[0]["usage"]["input_tokens"] == 700
    assert records[0]["usage"]["output_tokens"] == 30


@pytest.mark.asyncio
@pytest.mark.parametrize("source", SOURCE_IDENTITIES)
@pytest.mark.parametrize("root_only", [False, True])
async def test_canonical_source_controls_actual_background_http(tmp_path, source, root_only):
    async with canonical_query(tmp_path, source=source, root_only=root_only) as f:
        expected = int(not root_only or source == "root-background")
        assert len(f.compact_requests) == expected
        assert len(f.endpoint.requests) == 1 + expected
        assert not f.builder.token_budget_enabled
        assert not native_compaction_windows(f.builder._history[0])
        if expected:
            assert f.owner.ready(f.builder, f.execution)
            assert_background_usage(f)
        else:
            assert f.owner.current is None and not f.owner.pending_tasks()


@pytest.mark.asyncio
async def test_unconfigured_root_only_preserves_native_false_default(tmp_path):
    async with canonical_query(tmp_path, source="subagent-flag", root_only=None) as f:
        assert not f.execution.config.feature_flags.enabled("async_compaction_root_only")
        assert len(f.compact_requests) == 1 and f.owner.ready(f.builder, f.execution)
        assert_background_usage(f)


@pytest.mark.asyncio
async def test_token_budget_root_never_starts_async_http(tmp_path):
    async with canonical_query(tmp_path, source="root-background", root_only=True, token_budget=True) as f:
        assert f.builder.token_budget_enabled
        assert not f.compact_requests and len(f.endpoint.requests) == 1
        assert f.owner.current is None and not f.owner.pending_tasks()


@pytest.mark.asyncio
@pytest.mark.parametrize("source", ["root-background", "subagent-flag", "memory"])
@pytest.mark.parametrize("operation", ["ready", "take-now", "take-wait"])
async def test_existing_checkpoint_obeys_new_root_only_execution(tmp_path, source, operation):
    async with canonical_query(tmp_path, source=source, root_only=False) as f:
        candidate = f.owner.current
        assert candidate is not None and candidate.task.done() and candidate.replacement is not None
        before = deepcopy(f.builder.export_snapshot())
        used = f.budget.tokens_used()
        execution = with_root_only(f.execution)
        if operation == "ready":
            assert f.owner.ready(f.builder, execution) is (source == "root-background")
        else:
            result = await f.owner.take(f.builder, execution, wait=operation == "take-wait")
            assert result is (candidate if source == "root-background" else None)
        assert f.builder.export_snapshot() == before and f.budget.tokens_used() == used
        assert len(f.compact_requests) == 1
        assert_background_usage(f)


@pytest.mark.asyncio
@pytest.mark.parametrize("wait", [False, True])
async def test_disabled_take_does_not_wait_for_or_cancel_actual_child_http(tmp_path, wait):
    gate = asyncio.Event()
    async with canonical_query(tmp_path, source="subagent-flag", root_only=False, background_gate=gate) as f:
        candidate = f.owner.current
        assert candidate is not None and not candidate.task.done()
        before = deepcopy(f.builder.export_snapshot())
        result = await asyncio.wait_for(f.owner.take(f.builder, with_root_only(f.execution), wait=wait), 1)
        assert result is None and f.owner.current is candidate
        assert not candidate.task.done() and not f.compact_requests[0].closed
        assert f.builder.export_snapshot() == before
        gate.set()
        await asyncio.gather(*f.owner.pending_tasks())
        assert candidate.replacement is not None and len(f.compact_requests) == 1
        assert_background_usage(f)


@pytest.mark.asyncio
@pytest.mark.parametrize("source", ["subagent-flag", "subagent-source", "memory"])
@pytest.mark.parametrize("root_only", [False, True])
async def test_manual_transaction_clone_keeps_source_when_tool_owner_is_cleared(tmp_path, source, root_only):
    async with canonical_query(tmp_path, source=source, root_only=False) as f:
        before = deepcopy(f.builder.export_snapshot())
        transaction = clone_context_builder(f.builder)
        assert transaction._tool_execution_context is None and transaction._async_compaction is None
        assert transaction._history_store is not f.builder._history_store
        transaction.load_snapshot(deepcopy(before))
        transaction._async_compaction = f.owner
        transaction._async_compaction_execution = with_root_only(f.execution) if root_only else f.execution
        await transaction.compact(manual=True, tool_schemas=[], request_metadata=f.metadata)
        expected_count = 2 if root_only else 1
        assert len(f.compact_requests) == expected_count
        checkpoint = native_compaction_windows(transaction._history[0])[0]["output"][-1]
        assert checkpoint["encrypted_content"] == f"actual-checkpoint-{expected_count}"
        assert f.builder.export_snapshot() == before
        assert_background_usage(f)
