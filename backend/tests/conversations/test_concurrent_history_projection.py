from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor

from backend.conversations.repository import ConversationRepository


def test_other_conversation_reads_do_not_wait_for_generation_write(tmp_path, monkeypatch):
    repository = ConversationRepository(tmp_path)
    first, second = repository.create_conversation(), repository.create_conversation()
    before = repository.get_conversation_summary(first.id)
    repository._MAX_PROJECTION_ADMISSIONS = 0
    entered, release = threading.Event(), threading.Event()
    original = repository._write_generation

    def held_write(record, generation):
        entered.set()
        assert release.wait(5)
        original(record, generation)

    monkeypatch.setattr(repository, "_write_generation", held_write)
    with ThreadPoolExecutor(3) as executor:
        writer = executor.submit(repository.commit_turn_projection, first.id,
                                 assistant_message={"id": "a", "role": "assistant", "content": "done"})
        assert entered.wait(5)
        try:
            unrelated = executor.submit(repository.get_conversation_summary, second.id)
            assert unrelated.result(timeout=1).id == second.id
            same = executor.submit(repository.get_conversation_summary, first.id)
        finally:
            release.set()
        writer.result()
        after = repository.get_conversation_summary(first.id)
        assert after.message_count == 1
        assert same.result() in (before, after)


def test_fast_projection_retains_owned_history_and_recovers_terminal_overlay(tmp_path):
    repository = ConversationRepository(tmp_path)
    record = repository.create_conversation(transcript=[{"id": "u", "role": "user", "content": "task"}],
                                            context_snapshot={"history": [{"role": "user", "content": "task"}]})
    base = repository.get_projection_context(record.id)
    original_message = repository._record_cache[record.id].transcript[0]
    original_generation = repository._read_manifest(record.id)["current_generation"]
    summary = repository.commit_turn_projection(record.id,
        assistant_message={"id": "a", "role": "assistant", "content": "finished", "terminal_status": "completed"},
        context_delta={"set": {}, "removed": [], "history_from": 1,
                       "history": [{"role": "assistant", "content": "finished"}]},
        expected_revision=base[0], return_record=False)
    assert summary.message_count == 2
    assert repository._record_cache[record.id].transcript[0] is original_message
    assert len(base[1]["history"]) == 1
    assert repository._read_manifest(record.id)["current_generation"] == original_generation
    restored = ConversationRepository(tmp_path).get_conversation(record.id)
    assert restored.transcript[-1]["content"] == "finished"
    assert restored.context_snapshot["history"][-1]["content"] == "finished"
