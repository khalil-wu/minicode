"""Desktop turns use the same live-only thread contract as Codex session/session.rs."""
import asyncio

import pytest

from backend.agent.execution_journal import execution_journal_owner
from backend.agent.runtime import default_runtime
from backend.conversations.repository import ConversationRepository
from backend.tests.test_user_input_presentation_chain import session_for


@pytest.mark.asyncio
async def test_temporary_turns_keep_context_but_only_normal_turn_recovers(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("backend.ws.handler.CONVERSATION_DATA_DIR", tmp_path / "conversations")
    session, normal, adapter = session_for(tmp_path, monkeypatch)
    # The shared test fixture replaces the production repository after init.
    repo = session.conversation_repo
    session.conversation_runtime._conversation_repo = repo
    temporary = repo.create_conversation(execution_cwd=normal.execution_cwd, ephemeral=True)
    runtime = default_runtime()

    async def send(record, marker):
        session.active_conversation_id = record.id
        # The host must resolve persistence from the repository even if an
        # incoming adapter tries to override it in either direction.
        offset = len(session.ws.messages)
        await asyncio.wait_for(session.start_agent_run(marker, conversation_id=record.id, metadata={
            "ephemeral": not record.ephemeral, "user_message_id": marker + "-user",
            "assistant_message_id": marker + "-assistant", "client_command_id": marker + "-command",
        }), 25)
        task = session.run_manager.running_task_for(record.id)
        if task:
            await asyncio.wait_for(task, 25)
        await asyncio.gather(*tuple(session.execution_cleanup_tasks))
        await session.event_outbox.drain_delivery()
        await session.event_outbox.drain_persistence()
        events = [e for e in session.ws.messages[offset:] if e.get("conversation_id") == record.id]
        assert any(e["type"] == "agent.run.completed" for e in events), [
            (e["type"], e.get("message"), e.get("run_id"), e.get("reason")) for e in events[-12:]]
        assert any(e["type"] == "item.completed" and e.get("item", {}).get("id") == marker + "-user"
                   for e in events)
        return [e["run_id"] for e in events if e["type"] == "agent.run.completed"][-1]

    try:
        first = await send(temporary, "temp-first")
        second = await send(temporary, "temp-second")
        assert first != second
        assert len(adapter.requests) == 2
        assert any(m.role == "user" and "temp-first" in str(m.content) for m in adapter.requests[1])
        assert [m["content"] for m in repo.get_conversation(temporary.id).transcript] == [
            "temp-first", "fixture answer", "temp-second", "fixture answer"]
        ordinary = await send(normal, "regular-question")
        assert all("temp-first" not in str(m.content) for m in adapter.requests[-1])
        cold = ConversationRepository(repo.storage_root)
        assert cold.get_conversation(temporary.id) is None
        assert cold.get_conversation(normal.id).transcript[-1]["content"] == "fixture answer"
        for record, run in [(temporary, first), (temporary, second), (normal, ordinary)]:
            owner = execution_journal_owner("conversation", repo.store_instance_id(), record.id)
            journal = runtime._journal_root / owner / "events.jsonl"
            assert journal.exists() == (record is normal)
            assert (runtime._swarm_store.get_agent_run(run) is None) == record.ephemeral
        assert not list(repo.storage_root.glob(temporary.id + ".*"))
        replay = session.event_outbox.replay_path.read_text()
        assert "regular-question" in replay and "temp-first" not in replay and temporary.id not in replay
    finally:
        await session.session_lifecycle.shutdown(reason="temporary-chat-test")
