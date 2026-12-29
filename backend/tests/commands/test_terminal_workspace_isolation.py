from __future__ import annotations

from pathlib import Path

import pytest

from backend.agent.message import AgentEvent


@pytest.mark.asyncio
async def test_terminal_does_not_read_unrelated_locked_workspace_files(tmp_path, monkeypatch):
    from backend.tests.turns.test_committed_turn_changes import _NoProvider
    from backend.agent.context import ContextBuilder
    from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
    from backend.agent.loop_session import AgentLoopSessionContext
    from backend.agent.run_context import RunContext
    from backend.agent.runtime import AgentRuntime
    from backend.agent.state import AgentState
    from backend.agent.execution_journal import ExecutionJournal
    from backend.artifact.store import ArtifactStore
    from backend.config import AgentSettings, PermissionSettings, TokenBudget
    from backend.permissions.checker import PermissionChecker
    from backend.tools.registry import ToolRegistry

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    adapter = _NoProvider()
    runtime = AgentRuntime(metrics_file=tmp_path / "runtime" / "metrics.jsonl",
        swarm_store_dir=tmp_path / "runtime" / "swarm", enable_lease_heartbeat=False)
    context = RunContext(agent_runtime=runtime,
        execution_journal=ExecutionJournal("terminal-owner", base_dir=tmp_path / "journals"))
    state = AgentState(user_message="inspect", workspace_root=workspace, conversation_id="owner")

    locked = workspace / "plot.svg"
    locked.write_text("<svg />", encoding="utf-8")
    original_read = Path.read_bytes
    reads = []

    def read_locked_file(self):
        if self == locked:
            reads.append(self)
            raise PermissionError("locked plot.svg")
        return original_read(self)

    monkeypatch.setattr(Path, "read_bytes", read_locked_file)

    async def accepted_runner(**_kwargs):
        state.reply = "Inspection completed."
        yield AgentEvent.agent_message_completed(state.reply, item_id="final", source="model_final")
        yield AgentEvent.done(status="completed")

    session = AgentSession(llm=adapter, tool_registry=ToolRegistry(),
        artifact_store=ArtifactStore(storage_dir=str(tmp_path / "artifacts")),
        permission_checker=PermissionChecker(PermissionSettings(), workspace),
        agent_settings=AgentSettings(max_turn_seconds=10), token_budget=TokenBudget(),
        context_builder=ContextBuilder(llm=adapter))
    try:
        events = [event async for event in QueryEngine(runner=accepted_runner).submit(QuerySubmission(
            session=session, state=state, user_message=state.user_message,
            runtime=AgentLoopSessionContext(workspace_root=workspace, run_context=context)))]
        assert [event.data["status"] for event in events if event.type == "done"] == ["completed"]
        assert state.terminal_status == "completed" and not session.active_turn
        assert reads == []
        assert not any(event.type == "error" for event in events)
        journal_events = context.execution_journal.read_events()
        assert sum(event.event_type == "terminal" for event in journal_events) == 1
        assert not any(event.event_type == "error" for event in journal_events)
        assert not any(event.type == "turn.diff.updated" for event in events)
    finally:
        await session.aclose()
        runtime.close(release_lease=True)
