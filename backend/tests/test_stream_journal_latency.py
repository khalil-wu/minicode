from __future__ import annotations

import asyncio
import threading

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import ExecutionJournal
from backend.agent.loop import AgentLoopSessionContext
from backend.agent.message import AgentEvent
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.query_journal import QueryJournalRecorder
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, PermissionSettings, TokenBudget
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.tools.base import ToolResult
from backend.tools.registry import ToolRegistry


class SlowJournal:
    def __init__(self, *, fail=False):
        self.started = threading.Event()
        self.release = threading.Event()
        self.entries = []
        self.fail = fail

    def append(self, kind, payload):
        if payload.get("status") == "running":
            self.started.set()
            assert self.release.wait(5)
            if self.fail:
                raise OSError("actual progress write failed")
        self.entries.append((kind, payload))


def recorder(journal):
    return QueryJournalRecorder(journal=journal, metadata={}, state=AgentState(user_message="test"),
        context_builder=ContextBuilder(), turn_kernel=None, conversation_id="owner")


def test_cold_replay_keeps_model_tool_preview_separate_from_the_public_output(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.agent.tool_result_persistence.TOOL_RESULT_DATA_DIR", tmp_path / "results")
    journal = ExecutionJournal("preview-owner", base_dir=tmp_path / "journals")
    owner = recorder(journal)
    builder = owner.context_builder
    call = ToolCallEvent(id="large-read", name="read_file", arguments={"file_path": "large.txt"})
    builder.append_user("Read the file")
    builder.append_assistant_tool_calls([call])
    owner.record_event(AgentEvent("tool_call", {"id": call.id, "name": call.name, "args": call.arguments}))
    full = "begin\n" + ("source line\n" * 6000) + "end"
    builder.append_tool_result(call.id, call.name, ToolResult(full))
    event = AgentEvent("tool_result", {"id": call.id, "summary": full})
    owner.record_event(event)

    live_body = builder._history[-1].content
    from backend.mcp.result_projection import truncate_history_output
    assert live_body == truncate_history_output(full, {"mode": "bytes", "limit": 10_000})
    assert "<persisted-output>" not in live_body
    assert journal.read_events()[-1].payload["content"] == full
    assert journal.reconstruct_history()[-1]["content"] == live_body
    assert "model_content" not in event.data


@pytest.mark.asyncio
async def test_live_deltas_do_not_wait_for_disk_and_completion_keeps_journal_order():
    journal = SlowJournal()
    owner = recorder(journal)
    started = AgentEvent.agent_message_started()
    started_at = started.data["item"]["started_at_ms"]
    await owner.record_event_async(started)
    await owner.record_event_async(AgentEvent.agent_message_delta("first"))
    assert await asyncio.to_thread(journal.started.wait, 2)
    try:
        await asyncio.sleep(.13)
        await asyncio.wait_for(owner.record_event_async(AgentEvent.agent_message_delta(" second")), 1)
        await asyncio.sleep(.13)
        await asyncio.wait_for(owner.record_event_async(AgentEvent.agent_message_delta(" third")), 1)
        completion = asyncio.create_task(owner.record_event_async(
            AgentEvent.agent_message_completed("first second third", source="model_final")))
        await asyncio.sleep(0)
        assert not completion.done()
    finally:
        journal.release.set()
    await completion
    assert [(payload.get("status"), payload.get("content_delta"), payload.get("content_offset"))
        for _, payload in journal.entries[:2]] == [("running", "first", 0), ("running", " second third", 5)]
    assert journal.entries[-1][1]["content"] == "first second third"
    assert journal.entries[-1][1]["status"] == "completed"
    assert {payload["started_at_ms"] for _, payload in journal.entries} == {started_at}


@pytest.mark.asyncio
async def test_progress_write_error_is_reported_at_the_next_durable_boundary():
    journal = SlowJournal(fail=True)
    owner = recorder(journal)
    await owner.record_event_async(AgentEvent.agent_message_started())
    await owner.record_event_async(AgentEvent.agent_message_delta("partial"))
    assert await asyncio.to_thread(journal.started.wait, 2)
    journal.release.set()
    with pytest.raises(OSError, match="actual progress write failed"):
        await owner.record_event_async(AgentEvent.agent_message_completed("partial", source="model_final"))
    assert journal.entries == []


@pytest.mark.asyncio
async def test_cancelling_a_waiter_does_not_cancel_the_owned_progress_write():
    journal = SlowJournal()
    owner = recorder(journal)
    await owner.record_event_async(AgentEvent.agent_message_started())
    await owner.record_event_async(AgentEvent.agent_message_delta("partial"))
    assert await asyncio.to_thread(journal.started.wait, 2)
    waiter = asyncio.create_task(owner.flush_progress())
    await asyncio.sleep(0)
    waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiter
    journal.release.set()
    await owner.flush_progress()
    assert journal.entries[0][1]["content_delta"] == "partial"


@pytest.mark.asyncio
@pytest.mark.parametrize("ending", ["completed", "cancelled", "consumer_closed", "write_failed"])
async def test_query_terminal_waits_for_owned_stream_write_and_preserves_failure(tmp_path, monkeypatch, ending):
    journal = ExecutionJournal("stream-owner", base_dir=tmp_path / "journals")
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl",
        swarm_store_dir=tmp_path / "swarm", enable_lease_heartbeat=False)
    started, release = threading.Event(), threading.Event()
    append = journal.append

    def gated_append(kind, payload):
        if kind == "progress" and payload.get("status") == "running":
            started.set()
            assert release.wait(5)
            if ending == "write_failed":
                raise OSError("actual progress write failed")
        return append(kind, payload)

    monkeypatch.setattr(journal, "append", gated_append)
    visible = asyncio.Event()
    events = []

    async def runner(**kwargs):
        kwargs["state"].reply = "visible partial"
        yield AgentEvent.agent_message_started()
        yield AgentEvent.agent_message_delta("visible partial")
        if ending == "cancelled":
            await asyncio.Event().wait()
        yield AgentEvent.agent_message_completed("visible partial", source="model_final")
        yield AgentEvent.done(status="completed")

    submission = QuerySubmission(user_message="stream", session=AgentSession(
        llm=object(), tool_registry=ToolRegistry(), artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        agent_settings=AgentSettings(max_iterations=1), token_budget=TokenBudget()),
        runtime=AgentLoopSessionContext(task_id="stream-task",
            run_context=RunContext(agent_runtime=runtime, execution_journal=journal)))

    async def consume():
        stream = QueryEngine(runner=runner).submit(submission)
        async for event in stream:
            events.append(event)
            if event.type == "agent_message.delta":
                visible.set()
                if ending == "consumer_closed":
                    await stream.aclose()
                    return

    task = asyncio.create_task(consume())
    try:
        await asyncio.wait_for(visible.wait(), 2)
        assert await asyncio.to_thread(started.wait, 2)
        if ending == "cancelled":
            task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        assert not any(event.type in {"agent.run.completed", "done"} for event in events)
        release.set()
        if ending == "cancelled":
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            await task

        entries = journal.read_events()
        expected_status = "completed" if ending == "completed" else "failed" if ending == "write_failed" else "cancelled"
        assert runtime.list_runs()["runs"][0]["status"] == expected_status
        terminals = [entry for entry in entries if entry.event_type == "terminal"]
        assert len(terminals) == 1
        assert terminals[0].payload["status"] == expected_status
        if ending == "write_failed":
            journal_error = next(event for event in events if event.data.get("error_code") == "runtime.terminal_journal_failed")
            assert "actual progress write failed" in journal_error.data["message"]
        else:
            progress = next(entry for entry in entries if entry.payload.get("content_delta") == "visible partial")
            intent = next(entry for entry in entries if entry.payload.get("lifecycle") == "terminal_intent")
            assert progress.seq < intent.seq < terminals[0].seq
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        runtime.close(release_lease=True)
