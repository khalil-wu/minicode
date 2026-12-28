from __future__ import annotations

import asyncio

from backend.agent.checkpoint import AgentCheckpoint
from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import ExecutionJournal
from backend.agent.loop import AgentLoopSessionContext
from backend.agent.message import AgentEvent
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.runtime import AgentRuntime
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, PermissionSettings, TokenBudget
from backend.permissions.checker import PermissionChecker
from backend.tools.registry import ToolRegistry


def test_query_engine_owns_checkpoint_restore_and_preserves_new_run_fence(
    tmp_path,
    monkeypatch,
) -> None:
    checkpoint = AgentCheckpoint(
        session_id="session-resume",
        timestamp=123.0,
        user_message="old request",
        iterations=7,
        reply="partial reply",
        messages=[{"role": "assistant", "content": "restored evidence"}],
        tool_calls=[
            {
                "tool_name": "read_file",
                "tool_input": {"file_path": "README.md"},
                "tool_output": "evidence",
            }
        ],
        active_skills=["repo-inspection"],
        disabled_tools=["write_file"],
        loaded_deferred_tools=["preview_server"],
        stopped_reason="timeout",
        last_mutation_index=4,
        run_id="stale-run-id",
        conversation_id="conversation-resume",
        resume_payload={
            "run_id": "payload-stale-run",
            "conversation_id": "payload-stale-conversation",
            "custom_resume_fact": "kept",
        },
        schema_version=3,
        sequence=9,
    )
    monkeypatch.setattr(
        "backend.agent.query_recovery.load_latest_checkpoint",
        lambda session_id, **kwargs: checkpoint,
    )
    captured: dict[str, object] = {}

    async def runner(**kwargs):
        captured.update(kwargs)
        yield AgentEvent.done(status="completed")

    state = AgentState(user_message="continue", max_iterations=5)
    runtime = AgentRuntime(metrics_file=tmp_path / "runtime.jsonl")
    context = AgentLoopSessionContext(
        session_id="session-resume",
        metadata={
            "resume_from_checkpoint": True,
            "conversation_id": "conversation-resume",
        },
        run_context=RunContext(agent_runtime=runtime),
    )
    submission = QuerySubmission(
        user_message="continue",
        session=AgentSession(
            llm=object(),
            tool_registry=ToolRegistry(),
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
            permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
            agent_settings=AgentSettings(max_iterations=5),
            token_budget=TokenBudget(),
            context_builder=ContextBuilder(),
        ),
        state=state,
        runtime=context,
    )

    async def collect():
        return [event async for event in QueryEngine(runner=runner).submit(submission)]

    events = asyncio.run(collect())

    restored_metadata = captured["metadata"]
    restored_context = captured["context_builder"]
    assert isinstance(restored_metadata, dict)
    assert restored_metadata["run_id"] not in {"stale-run-id", "payload-stale-run"}
    assert restored_metadata["conversation_id"] == "conversation-resume"
    assert restored_metadata["custom_resume_fact"] == "kept"
    assert restored_metadata["checkpoint_origin"]["run_id"] == "stale-run-id"
    assert restored_metadata["_query_engine_recovery_restored"] is True
    assert state.iterations == 7
    assert state.max_iterations >= 12
    assert state.reply == "partial reply"
    assert state.disabled_tools == {"write_file"}
    assert state.loaded_deferred_tools == {"preview_server"}
    assert state._last_mutation_index == 4
    assert len(state.tool_calls) == 1
    assert isinstance(restored_context, ContextBuilder)
    assert restored_context.export_snapshot()["history"][0]["content"] == "restored evidence"
    assert captured["turn_kernel"]._next_user_message == ""
    notices = [event for event in events if event.type == "system_notice"]
    assert len(notices) == 1
    assert notices[0].data["checkpoint_origin"]["sequence"] == 9


def test_query_engine_does_not_reclassify_runtime_bug_as_provider_error(tmp_path) -> None:
    async def broken_runner(**kwargs):
        del kwargs
        raise RuntimeError("internal projection detail must not leak")
        yield  # pragma: no cover - keeps this an async generator

    runtime = AgentRuntime(
        metrics_file=tmp_path / "runtime.jsonl",
        swarm_store_dir=tmp_path / "swarm",
    )
    submission = QuerySubmission(
        user_message="trigger runtime boundary",
        session=AgentSession(
            llm=object(),
            tool_registry=ToolRegistry(),
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
            permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
            agent_settings=AgentSettings(max_iterations=2),
            token_budget=TokenBudget(),
            context_builder=ContextBuilder(),
        ),
        state=AgentState(user_message="trigger runtime boundary", max_iterations=2),
        runtime=AgentLoopSessionContext(
            session_id="session-runtime-failure",
            run_context=RunContext(agent_runtime=runtime),
        ),
    )

    async def collect():
        return [
            event
            async for event in QueryEngine(runner=broken_runner).submit(submission)
        ]

    events = asyncio.run(collect())
    error = next(event for event in events if event.type == "error")
    done = next(event for event in events if event.type == "done")

    assert error.data["error_type"] == "runtime"
    assert error.data["recoverable"] is False
    assert "internal projection detail" not in error.data["message"]
    assert done.data["status"] == "failed"
    assert done.data["reason"] == "runtime_error"


def test_query_engine_journals_tool_claim_before_terminal_commit(tmp_path) -> None:
    journal = ExecutionJournal("main-journal", base_dir=tmp_path / "sidechains")

    async def runner(**_kwargs):
        yield AgentEvent.tool_call(
            "call-write",
            "write_file",
            {"file_path": "report.txt", "content": "done"},
            side_effect_kind="workspace",
            idempotent=False,
        )
        yield AgentEvent.done(status="cancelled", reason="user_interrupted")

    submission = QuerySubmission(
        user_message="write the report",
        session=AgentSession(
            llm=object(),
            tool_registry=ToolRegistry(),
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
            permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
            agent_settings=AgentSettings(max_iterations=2),
            token_budget=TokenBudget(),
            context_builder=ContextBuilder(),
        ),
        state=AgentState(user_message="write the report", max_iterations=2),
        runtime=AgentLoopSessionContext(
            session_id="session-journal",
            metadata={
                "conversation_id": "conversation-journal",
            },
            run_context=RunContext(execution_journal=journal),
        ),
    )

    async def collect():
        return [event async for event in QueryEngine(runner=runner).submit(submission)]

    asyncio.run(collect())
    events = journal.read_events()
    lifecycles = [
        event.payload.get("lifecycle")
        for event in events
        if event.event_type == "system"
    ]
    terminal = next(event for event in events if event.event_type == "terminal")

    assert lifecycles[:2] == ["turn_started", "provider_claimed"]
    assert lifecycles.index("terminal_intent") < lifecycles.index(
        "runtime_terminal_committed"
    )
    assert lifecycles.index("runtime_terminal_committed") < lifecycles.index(
        "provider_completed"
    )
    assert journal.unresolved_tool_uses() == []
    synthetic = next(
        event
        for event in journal.read_events()
        if event.event_type == "tool_result" and event.payload.get("synthetic")
    )
    assert synthetic.payload["tool_name"] == "write_file"
    assert synthetic.payload["status"] == "cancelled"
    assert terminal.payload["manual_recovery_required"] is True
    assert terminal.payload["tool_pairs_complete"] is True
    assert terminal.payload["uncertain_tool_uses"][0]["tool_call_id"] == "call-write"
    assert terminal.seq > next(
        event.seq for event in events if event.event_type == "tool_use"
    )


def test_query_engine_canonically_rejects_completed_tool_only_turn(tmp_path) -> None:
    async def runner(**_kwargs):
        yield AgentEvent.tool_call(
            "call-read",
            "read_file",
            {"file_path": "README.md"},
        )
        yield AgentEvent.tool_result(
            "call-read",
            "README content",
            status="success",
        )
        yield AgentEvent.done(status="completed")

    runtime = AgentRuntime(metrics_file=tmp_path / "runtime.jsonl")
    submission = QuerySubmission(
        user_message="read it and answer",
        session=AgentSession(
            llm=object(),
            tool_registry=ToolRegistry(),
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
            permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
            agent_settings=AgentSettings(max_iterations=2),
            token_budget=TokenBudget(),
            context_builder=ContextBuilder(),
        ),
        state=AgentState(user_message="read it and answer", max_iterations=2),
        runtime=AgentLoopSessionContext(
            session_id="session-tool-only",
            run_context=RunContext(agent_runtime=runtime),
        ),
    )

    async def collect():
        return [event async for event in QueryEngine(runner=runner).submit(submission)]

    events = asyncio.run(collect())
    completion = next(event for event in events if event.type == "agent.run.completed")
    terminal = next(event for event in events if event.type == "done")
    error = next(
        event
        for event in events
        if event.type == "error" and event.data.get("error_type") == "missing_final_answer"
    )

    assert completion.data["status"] == "partial"
    assert completion.data["summary"] == "missing_final_answer"
    assert terminal.data["status"] == "partial"
    assert terminal.data["reason"] == "missing_final_answer"
    assert error.data["recoverable"] is False
    assert [event.type for event in events].index("agent.run.completed") < [
        event.type for event in events
    ].index("done")


def test_query_engine_suspend_cancel_reason_saves_resumable_checkpoint_without_cancelled_terminal(tmp_path) -> None:
    import json
    from contextlib import aclosing
    import pytest
    from backend.agent.checkpoint import load_latest_run_checkpoint
    from backend.agent.context import ContextBuilder
    from backend.agent.message import AgentEvent
    from backend.agent.turn_kernel import TurnKernel
    from backend.extensions.lifecycle_observer import ExtensionLifecycleObserver
    from backend.llm.base import LLMMessage, ToolCallEvent

    runtime = AgentRuntime(metrics_file=tmp_path / "runtime.jsonl")
    extension_events: list[dict] = []

    class FakeExtensionRunner:
        async def emit(self, event):
            extension_events.append(event)

    entered = asyncio.Event()
    ctx_builder = ContextBuilder(conversation_id="conv-suspend", workspace_root=tmp_path)
    ctx_builder._history_store.append(LLMMessage(role="user", content="hello"))
    ctx_builder._history_store.append(
        LLMMessage(
            role="assistant",
            content="checking",
            tool_calls=[ToolCallEvent(id="call-dangling", name="read_file", arguments={"file_path": "a.py"})],
        )
    )
    run_context = RunContext(agent_runtime=runtime)
    observer = ExtensionLifecycleObserver(
        runner=FakeExtensionRunner(),
        user_message="hello",
        run_context=run_context,
    )

    def observer_factory(**_kwargs):
        return observer

    async def hanging_runner(**_kwargs):
        entered.set()
        await asyncio.Event().wait()
        yield AgentEvent.done(status="completed")

    journal = ExecutionJournal("suspend-journal", base_dir=tmp_path / "sidechains")
    run_context.execution_journal = journal
    child_cancelled_reasons: list[str] = []

    original_cancel_children = runtime.cancel_child_subagent_tasks

    def capture_cancel_children(run_id: str, *, reason: str = "parent_cancelled", force: bool = False):
        child_cancelled_reasons.append(reason)
        return original_cancel_children(run_id, reason=reason, force=force)

    runtime.cancel_child_subagent_tasks = capture_cancel_children

    submission = QuerySubmission(
        user_message="hello",
        session=AgentSession(
            llm=object(),
            tool_registry=ToolRegistry(),
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
            permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
            agent_settings=AgentSettings(max_iterations=2),
            token_budget=TokenBudget(),
            context_builder=ctx_builder,
            lifecycle_observer_factory=observer_factory,
        ),
        state=AgentState(user_message="hello", conversation_id="conv-suspend", max_iterations=2),
        runtime=AgentLoopSessionContext(
            session_id="session-suspend",
            metadata={"run_id": "run-suspend-1", "turn_id": "turn-suspend-1"},
            run_context=run_context,
        ),
    )

    emitted: list[AgentEvent] = []

    async def scenario() -> None:
        async def drive():
            async with aclosing(QueryEngine(runner=hanging_runner).submit(submission)) as stream:
                async for event in stream:
                    emitted.append(event)

        task = asyncio.create_task(drive())
        entered_waiter = asyncio.create_task(entered.wait())
        try:
            done, _ = await asyncio.wait(
                {entered_waiter, task},
                timeout=5,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not done:
                raise TimeoutError("Timed out waiting for hanging_runner")
            if task in done:
                await task
                raise AssertionError("Query task exited before entering hanging_runner")
        finally:
            if not entered_waiter.done():
                entered_waiter.cancel()
        run_context.cancel_reason = "session_shutdown"
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=5)

    try:
        asyncio.run(scenario())
    finally:
        runtime.close()

    assert not any(event.type == "done" for event in emitted)
    assert not any(event.type == "agent.run.completed" for event in emitted)
    assert child_cancelled_reasons == ["session_shutdown"]
    assert not any(
        msg.role == "user" and "[Request interrupted by user]" in str(msg.content)
        for msg in ctx_builder._history
    )
    assert not any(msg.content_kind == "generic.turn_aborted" for msg in ctx_builder._history)
    assert any(
        msg.role == "tool" and msg.tool_call_id == "call-dangling"
        for msg in ctx_builder._history
    )
    checkpoint = load_latest_run_checkpoint(
        "session-suspend",
        base_dir=runtime.state_root,
        conversation_id="conv-suspend",
    )
    assert checkpoint is not None
    assert checkpoint.stopped_reason == "suspended"
    assert not any(
        entry.event_type == "terminal"
        for entry in journal.read_events()
    )
    assert not any(
        msg.get("role") == "assistant"
        for msg in observer._messages
    )
    assert any(ev.get("type") == "agent_end" for ev in extension_events)
    metrics = [
        json.loads(line)
        for line in (tmp_path / "runtime.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert any(row["event"] == "run_suspended" and row.get("run_id") == "run-suspend-1" for row in metrics)
    assert not any(row["event"] == "run_completed" and row.get("run_id") == "run-suspend-1" for row in metrics)

    # Verify manual Stop (user_interrupted) still keeps its normal cancelled contract.
    manual_ctx = ContextBuilder(conversation_id="conv-stop", workspace_root=tmp_path)
    manual_runtime = AgentRuntime(metrics_file=tmp_path / "runtime-stop.jsonl")
    manual_run_context = RunContext(agent_runtime=manual_runtime)
    manual_entered = asyncio.Event()

    async def manual_hanging_runner(**_kwargs):
        manual_entered.set()
        await asyncio.Event().wait()
        yield AgentEvent.done(status="completed")

    manual_emitted: list[AgentEvent] = []

    async def manual_scenario() -> None:
        submission_stop = QuerySubmission(
            user_message="stop me",
            session=AgentSession(
                llm=object(),
                tool_registry=ToolRegistry(),
                artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts-stop"),
                permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
                agent_settings=AgentSettings(max_iterations=1),
                token_budget=TokenBudget(),
                context_builder=manual_ctx,
            ),
            state=AgentState(user_message="stop me", conversation_id="conv-stop", max_iterations=1),
            runtime=AgentLoopSessionContext(
                session_id="session-stop",
                metadata={"run_id": "run-stop-1", "turn_id": "turn-stop-1"},
                run_context=manual_run_context,
            ),
        )

        async def drive():
            async with aclosing(QueryEngine(runner=manual_hanging_runner).submit(submission_stop)) as stream:
                async for event in stream:
                    manual_emitted.append(event)

        task = asyncio.create_task(drive())
        entered_waiter = asyncio.create_task(manual_entered.wait())
        try:
            done, _ = await asyncio.wait(
                {entered_waiter, task},
                timeout=5,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not done:
                raise TimeoutError("Timed out waiting for manual_hanging_runner")
            if task in done:
                await task
                raise AssertionError("Manual stop task exited early")
        finally:
            if not entered_waiter.done():
                entered_waiter.cancel()
        manual_run_context.cancel_reason = "user_interrupted"
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=5)

    try:
        asyncio.run(manual_scenario())
    finally:
        manual_runtime.close()
    done_event = next(event for event in manual_emitted if event.type == "done")
    assert done_event.data["status"] == "cancelled"
    assert done_event.data["reason"] == "user_interrupted"


def test_run_agent_loop_suspend_branch_reconciles_without_user_interrupt_marker(tmp_path, monkeypatch) -> None:
    import pytest
    from contextlib import aclosing
    from backend.agent.checkpoint import load_latest_run_checkpoint
    from backend.agent.context import ContextBuilder
    from backend.agent.loop import run_agent_loop
    from backend.agent.state import AgentState
    from backend.config import LLMSettings
    from backend.llm.base import LLMMessage, ToolCallEvent
    from backend.llm.openai_adapter import OpenAIAdapter

    runtime = AgentRuntime(metrics_file=tmp_path / "loop-suspend.jsonl")
    llm = OpenAIAdapter(LLMSettings(api_key="", provider="openai", wire_api="responses"))
    ctx_builder = ContextBuilder(conversation_id="conv-loop-suspend", workspace_root=tmp_path)
    ctx_builder._history_store.append(LLMMessage(role="user", content="inspect"))
    ctx_builder._history_store.append(
        LLMMessage(
            role="assistant",
            content="",
            tool_calls=[ToolCallEvent(id="call-loop", name="read_file", arguments={"file_path": "x.py"})],
        )
    )
    run_context = RunContext(agent_runtime=runtime)
    entered = asyncio.Event()

    async def fake_admit(self, **_kwargs):
        del self
        entered.set()
        await asyncio.Event().wait()
        if False:  # pragma: no cover - keeps async generator signature
            yield None

    monkeypatch.setattr("backend.agent.turn_iteration_admission.TurnIterationAdmission.admit", fake_admit)

    state = AgentState(user_message="inspect", conversation_id="conv-loop-suspend", max_iterations=1)
    events: list[AgentEvent] = []

    async def scenario() -> None:
        async def drive():
            async with aclosing(
                run_agent_loop(
                    llm=llm,
                    tool_registry=ToolRegistry(),
                    artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts-loop"),
                    permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
                    user_message="inspect",
                    context_builder=ctx_builder,
                    agent_settings=AgentSettings(max_iterations=1),
                    token_budget=TokenBudget(),
                    state=state,
                    session_id="session-loop-suspend",
                    metadata={"run_id": "run-loop-suspend", "turn_id": "turn-loop-suspend"},
                    run_context=run_context,
                    session_context=AgentLoopSessionContext(
                        session_id="session-loop-suspend",
                        metadata={"run_id": "run-loop-suspend", "turn_id": "turn-loop-suspend"},
                        run_context=run_context,
                    ),
                )
            ) as stream:
                async for event in stream:
                    events.append(event)

        task = asyncio.create_task(drive())
        entered_waiter = asyncio.create_task(entered.wait())
        try:
            done, _ = await asyncio.wait(
                {entered_waiter, task},
                timeout=5,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not done:
                raise TimeoutError("Timed out waiting for fake_admit")
            if task in done:
                await task
                raise AssertionError("Loop task exited before entering fake_admit")
        finally:
            if not entered_waiter.done():
                entered_waiter.cancel()
        run_context.cancel_reason = "disconnect_timeout"
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=5)

    try:
        asyncio.run(scenario())
    finally:
        asyncio.run(llm.aclose())
        runtime.close()

    assert not any(event.type == "done" for event in events)
    assert state.terminal_status is None
    assert not any(
        msg.role == "user" and "[Request interrupted by user]" in str(msg.content)
        for msg in ctx_builder._history
    )
    assert not any(msg.content_kind == "generic.turn_aborted" for msg in ctx_builder._history)
    assert any(msg.role == "tool" and msg.tool_call_id == "call-loop" for msg in ctx_builder._history)
    checkpoint = load_latest_run_checkpoint(
        "session-loop-suspend",
        base_dir=runtime.state_root,
        conversation_id="conv-loop-suspend",
    )
    assert checkpoint is not None
    assert checkpoint.stopped_reason == "suspended"
