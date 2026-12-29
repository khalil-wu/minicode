"""Desktop turns use the same live-only thread contract as Codex session/session.rs."""
import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent.execution_journal import execution_journal_owner
from backend.agent.runtime import default_runtime
from backend.conversations.repository import ConversationLifecycleBusyError, ConversationRepository
from backend.conversations.turn_environment_state import TurnEnvironmentState
from backend.tests.protocol.test_user_input_presentation_chain import session_for
from backend.ws.handlers.checkpoint import handle_agent_resume
from backend.ws.payload_contracts import validate_session_projection_payload


@pytest.mark.asyncio
async def test_temporary_resume_never_reads_saved_checkpoints(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("backend.ws.handler.CONVERSATION_DATA_DIR", tmp_path / "conversations")
    session, normal, _ = session_for(tmp_path, monkeypatch)
    session.conversation_runtime._conversation_repo = session.conversation_repo
    owner = session.conversation_repo.create_conversation(execution_cwd=normal.execution_cwd, ephemeral=True)
    session.active_conversation_id = owner.id
    session.session_lifecycle.workspace_root = Path(owner.execution_cwd)
    monkeypatch.setattr("backend.services.checkpoint_service.prepare_run_checkpoint_resume",
                        lambda **_: pytest.fail("temporary chat consulted checkpoint storage"))
    try:
        assert await handle_agent_resume(session, {"conversation_id": owner.id})
        await session.event_outbox.drain_delivery()
        results = [e for e in session.ws.messages if e["type"] == "checkpoint.run.resume"]
        assert len(results) == 1, session.ws.messages
        result = results[0]
        assert result["conversation_id"] == owner.id and result["resumed"] is False
    finally:
        await session.session_lifecycle.shutdown(reason="temporary-resume-test")


@pytest.mark.asyncio
async def test_temporary_projection_is_live_without_a_directory_row(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("backend.ws.handler.CONVERSATION_DATA_DIR", tmp_path / "conversations")
    session, normal, _ = session_for(tmp_path, monkeypatch)
    repo = session.conversation_repo
    session.conversation_runtime._conversation_repo = repo
    temporary = repo.create_conversation(execution_cwd=normal.execution_cwd, ephemeral=True)
    try:
        for owner in (temporary, normal, temporary):
            session.active_conversation_id = owner.id
            assert await session.send_conversation_list()
            await session.event_outbox.drain_delivery()
            event = [entry for entry in session.ws.messages if entry["type"] == "conversation.list"][-1]
            assert event["active_conversation_id"] == event["active_conversation"]["id"] == owner.id
            assert bool(event["active_conversation"].get("ephemeral")) == owner.ephemeral
            assert temporary.id not in {item["id"] for item in event["conversations"]}
            assert temporary.id not in session._directory_known_ids
            assert normal.id in session._directory_known_ids
            validate_session_projection_payload(event)
        for overrides in ({"ephemeral": False}, {"ephemeral": 1}, {"id": normal.id}):
            with pytest.raises(ValueError):
                validate_session_projection_payload({**event, "active_conversation": {
                    **event["active_conversation"], **overrides}})
    finally:
        await session.session_lifecycle.shutdown(reason="temporary-directory-test")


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
        assert not list(repo.storage_root.glob(f"*{temporary.id}*"))
        replay = session.event_outbox.replay_path.read_text()
        assert "regular-question" in replay and "temp-first" not in replay and temporary.id not in replay
    finally:
        await session.session_lifecycle.shutdown(reason="temporary-chat-test")
    assert not repo.is_live_ephemeral(temporary.id)
    assert runtime.get_run(first) is None and runtime.get_run(second) is None
    assert runtime.get_run(ordinary) is not None


@pytest.mark.asyncio
async def test_live_lifecycle_keeps_ownership_without_a_named_file(tmp_path):
    repo = ConversationRepository(tmp_path)
    other = ConversationRepository(tmp_path)
    tid = repo.create_conversation(ephemeral=True).id
    normal = repo.create_conversation()
    with repo.conversation_lifecycle(tid) as owner:
        with repo.conversation_lifecycle(tid, lock=owner) as same:
            assert same is owner
        with pytest.raises(ValueError):
            with repo.conversation_lifecycle(normal.id, lock=owner):
                pytest.fail("owner escaped its conversation")
        with pytest.raises(ConversationLifecycleBusyError):
            with other.conversation_lifecycle_shared(tid):
                pytest.fail("foreign read entered an exclusive operation")
        with pytest.raises(ConversationLifecycleBusyError):
            other.delete_conversation(tid, lifecycle_lock=owner)
        with pytest.raises(ConversationLifecycleBusyError):
            await asyncio.to_thread(repo.delete_conversation, tid)
        assert not list(tmp_path.glob(f"*{tid}*"))

    entered = asyncio.Event()

    async def read():
        with repo.conversation_lifecycle_shared(tid):
            entered.set()
            await asyncio.Event().wait()

    reader = asyncio.create_task(read())
    await asyncio.wait_for(entered.wait(), timeout=2)
    with repo.conversation_lifecycle_shared(tid):
        with pytest.raises(ConversationLifecycleBusyError):
            with other.conversation_lifecycle_shared(tid):
                pytest.fail("an unrelated repository borrowed a live reader's ownership")
        reader.cancel()
        with pytest.raises(asyncio.CancelledError):
            await reader
        with pytest.raises(ConversationLifecycleBusyError):
            await asyncio.to_thread(repo.delete_conversation, tid)
        assert not list(tmp_path.glob(f"*{tid}*"))
    with repo.conversation_lifecycle(tid) as last:
        assert await asyncio.to_thread(repo.delete_conversation, tid, lifecycle_lock=last)
    assert not repo.is_live_ephemeral(tid)
    with pytest.raises(ConversationLifecycleBusyError):
        with repo.conversation_lifecycle(tid, lock=last):
            pytest.fail("expired owner reopened a released lifecycle")
    assert not list(tmp_path.glob(f"*{tid}*"))
    assert other.get_conversation(normal.id)


def test_temporary_workspace_retains_outputs_without_prompt_or_persisted_turn_policy(tmp_path, monkeypatch):
    trust = tmp_path / "trust.json"
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust)
    repo = ConversationRepository(tmp_path / "conversations")
    base = str(tmp_path / "tasks")
    temporary = repo.create_conversation(projectless_base=base, initial_prompt="private testcase", ephemeral=True)
    normal = repo.create_conversation(projectless_base=base, initial_prompt="normal testcase")
    assert Path(temporary.execution_cwd).name == "new-chat"
    assert Path(normal.execution_cwd).name == "normal-testcase"
    assert "private-testcase" not in trust.read_text()
    assert str(Path(temporary.execution_cwd).resolve()) in json.loads(trust.read_text())
    output = Path(temporary.projectless_output_dir) / "deliverable.txt"
    output.write_text("keep")
    turns = TurnEnvironmentState(repo)
    for n in (1, 2):
        scope = SimpleNamespace(instruction_paths=lambda: ([f"/root{n}"], [], []),
                                platform_os="macos", cwd_uri=f"file:///root{n}")
        attachment = SimpleNamespace(permission_scope=scope, selection=SimpleNamespace(environment_id="local"),
                                     config=SimpleNamespace(sandbox_mode="workspace-write"))
        turns.save(temporary.id, str(n), SimpleNamespace(turn_environments=lambda: [attachment]))
    assert not turns.path(temporary.id).exists()
    turns.get(temporary.id, "1", "local")["writable_roots"].clear()
    assert TurnEnvironmentState(repo).get(temporary.id, "1", "local")["writable_roots"] == ["/root1"]
    assert turns.get(temporary.id, None, "local")["cwd_uri"] == "file:///root2"
    assert TurnEnvironmentState(ConversationRepository(repo.storage_root)).get(temporary.id, None, "local") is None
    assert repo.release_ephemeral(temporary.id)
    assert turns.get(temporary.id, None, "local") is None
    assert output.read_text() == "keep"
