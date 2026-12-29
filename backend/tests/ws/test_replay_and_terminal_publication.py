from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import ExecutionJournal
from backend.agent.message import AgentEvent
from backend.agent.query_journal import QueryJournalRecorder
from backend.agent.query_terminal import QueryTerminalTransaction
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.ws.event_log import WebSocketReplayEventStore
from backend.ws.event_outbox import EventOutbox


@pytest.mark.asyncio
async def test_replay_window_appends_between_batched_trims(tmp_path, monkeypatch):
    store = WebSocketReplayEventStore(session_id="audit", root_dir=tmp_path)
    outbox = EventOutbox(session_id="audit", websocket=None, replay_root=tmp_path, replay_limit=5,
                         cleanup_tasks=set(), has_active_run=lambda: False,
                         requires_conversation_owner=lambda *_: False, workspace_scoped_event_types=(),
                         replay_state=(store, []))
    rewrites = []
    original = store.rewrite

    def record_rewrite(events):
        rewrites.append(len(events))
        original(events)

    monkeypatch.setattr(store, "rewrite", record_rewrite)
    for seq in range(1, 21):
        item, window = outbox._stage({"type": "agent_message_delta", "conversation_id": "conv_audit00",
                                     "seq": seq, "content": "delta"})
        await outbox._persist_batch([item], window)
    assert rewrites == [5, 5, 5, 5]
    assert [event["seq"] for event in store.load(limit=5)] == list(range(16, 21))
    replay, gap = outbox.replay_window_after(17)
    assert not gap
    assert [event["seq"] for event in replay] == [18, 19, 20]


@pytest.mark.asyncio
async def test_cancelling_terminal_publication_finishes_the_same_transaction(tmp_path):
    entered, release = threading.Event(), threading.Event()
    recorded = []

    class GatedRecorder(QueryJournalRecorder):
        def record_terminal_intent(self, event):
            super().record_terminal_intent(event)
            recorded.append(("intent", event.data["status"]))
            entered.set()
            assert release.wait(5)

        def record_terminal(self, event):
            super().record_terminal(event)
            recorded.append(("terminal", event.data["status"]))

    state, context = AgentState(user_message="task", reply="done"), ContextBuilder()
    journal = ExecutionJournal("terminal-cancellation", base_dir=tmp_path)
    recorder = GatedRecorder(journal, {}, state, context, None, "conv-terminal")
    await recorder.record_event_async(AgentEvent("agent_message.delta", {
        "item_id": "answer", "delta": "done", "source": "model_final",
    }))

    transaction = QueryTerminalTransaction(
        turn_ctx=SimpleNamespace(state=state, context_builder=context, turn_kernel=None, metadata={}, run_context=RunContext()),
        journal=recorder,
    )
    task = asyncio.create_task(transaction.commit(AgentEvent.done(status="completed"), validate=False))
    assert await asyncio.to_thread(entered.wait, 2)
    try:
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
    finally:
        release.set()
    result = await task
    assert result.status == "completed"
    assert transaction.finalized
    assert recorded == [("intent", "completed"), ("terminal", "completed")]
    entries = ExecutionJournal("terminal-cancellation", base_dir=tmp_path).read_events()
    progress = next(entry for entry in entries if entry.event_type == "progress")
    intent = next(entry for entry in entries if entry.payload.get("lifecycle") == "terminal_intent")
    assert progress.payload["content_delta"] == "done" and progress.seq < intent.seq
    assert not result.evidence_events
