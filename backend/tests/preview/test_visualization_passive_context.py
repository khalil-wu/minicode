"""Native projection, private history and the existing projection commit owner."""
from __future__ import annotations

import asyncio
from copy import deepcopy
import json
import os
from pathlib import Path
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import ExecutionJournal
from backend.agent.state import AgentState
from backend.conversations.repository import ConversationRepository
from backend.conversations.visualization_passive_context import (
    normalize_turn_context, read_visualization_passive_context,
)
from backend.conversations.visualization_state import VisualizationStateStore, _json_text
from backend.llm.base import LLMAdapter, LLMMessage, estimate_llm_message_tokens
from backend.services.conversation_projection_service import replay_pending_conversation_projections
from backend.tests.turns.test_cross_window_queue_ownership import _manager, _message
from backend.tests.responses.test_source_accepted_responses_input import adapter_with_gate
from backend.ws.execution_context import ConversationThreadRuntime
from backend.ws.passive_context import inject_visualization_passive_context, reset_passive_context_key


PROJECT_ROOT = Path(__file__).resolve().parents[3]


class Replies(LLMAdapter):
    async def stream_chat(self, messages, tools=None, metadata=None):
        if False:
            yield None

    async def simple_chat(self, messages, *, max_tokens=None):
        return "Actual retained context"


def context_pair(key="actual-key", call_id="visualization_state_actual"):
    return {"key": key, "items": [
        {"type": "function_call", "name": "untrusted_input", "call_id": call_id, "arguments": "{}"},
        {"type": "function_call_output", "call_id": call_id,
            "output": [{"type": "input_text", "text": '{"path":"/actual/chart.html","state":{"x":2}}'}]},
    ]}


def node_projection(records, display=None, attachments=None):
    node = os.environ.get("MINICODE_EDITOR_NODE") or shutil.which("node")
    assert node is not None, "The desktop projection requires its configured Node runtime"
    payload = {"records": records, "display": display or {"hostId": "local", "threadId": "actual-thread"},
        "attachments": attachments}
    result = subprocess.run([node, str(PROJECT_ROOT / "backend/conversations/visualization_projection_cli.mjs")],
        input=_json_text(payload), encoding="utf-8", capture_output=True, check=True)
    return json.loads(result.stdout)


def record(path, value, *, host="local", thread="actual-thread"):
    return {"hostId": host, "threadId": thread, "path": path, "state": {"modelContent": value}}


def projected_outputs(context):
    return [json.loads(item["output"][0]["text"]) for item in context["items"]
        if item["type"] == "function_call_output"]


def codepoint_hash(value):
    hashed = 0xcbf29ce484222325
    for character in value:
        hashed = ((hashed ^ ord(character)) * 1099511628211) & ((1 << 64) - 1)
    return f"{hashed:016x}"


def test_projection_uses_separate_last_hundred_maps_and_stable_unicode_hash():
    records = {field: {f"/actual/{index:03}.html": record(f"/actual/{index:03}.html", {"label": "图📈", "index": index})
        for index in range(105)} for field in ("state", "interaction")}
    first, second = node_projection(records), node_projection(records)
    outputs = projected_outputs(first)
    assert len(first["items"]) == 400 and len(outputs) == 200
    assert [row["state"]["index"] for row in outputs[:100]] == list(range(5, 105))
    assert [row["interaction"]["index"] for row in outputs[100:]] == list(range(5, 105))
    hashed = [{"widgetId": f"/actual/{index:03}.html", "field": field,
        "state": {"label": "图📈", "index": index}} for field in ("state", "interaction") for index in range(5, 105)]
    assert first["key"] == second["key"] == codepoint_hash(_json_text(hashed))
    assert first["items"][0]["call_id"] != second["items"][0]["call_id"]
    for call, output in zip(first["items"][::2], first["items"][1::2]):
        assert call["call_id"] == output["call_id"] and call["arguments"] == "{}"


@pytest.mark.parametrize("value", [None, {"nested": [{"a": 1, "b": "图"}, False]}])
def test_attachment_dedup_keeps_the_hash_but_does_not_inject_an_empty_pair(value):
    path = "/actual/interacted.html"
    records = {"state": {}, "interaction": {path: record(path, value)}}
    attachment_value = None if value is None else {"nested": [{"b": "图", "a": 1}, False]}
    full = node_projection(records)
    duplicate = node_projection(records, attachments=[{
        "id": path, "untrusted": True, "structuredContent": attachment_value}])
    assert duplicate == {"key": full["key"], "items": []}
    assert len(node_projection(records, attachments=[{
        "id": path, "untrusted": False, "structuredContent": value}])["items"]) == 2
    assert len(node_projection(records, attachments=[{
        "id": path, "untrusted": True, "structuredContent": {"different": True}}])["items"]) == 2


def test_projection_byte_limit_retains_whole_utf8_pairs_and_stops_at_first_excess():
    paths = [f"/actual/{index:03}.html" for index in range(9)]
    records = {"state": {path: record(path, "图📈" * 2200) for path in paths}, "interaction": {}}
    result = node_projection(records)
    # Each valid 15.4KiB state is larger on the wire because its JSON is quoted.
    sizes = [len(_json_text(result["items"][index:index + 2]).encode())
        for index in range(0, len(result["items"]), 2)]
    next_pair = node_projection({"state": {paths[-1]: records["state"][paths[-1]]}, "interaction": {}})["items"]
    assert len(result["items"]) % 2 == 0 and len(result["items"]) < 18
    assert sum(sizes) <= 131072 < sum(sizes) + len(_json_text(next_pair).encode())
    assert [item["path"] for item in projected_outputs(result)] == paths[:len(sizes)]


def test_private_content_and_foreign_display_state_do_not_reach_the_model(tmp_path):
    repository = ConversationRepository(tmp_path)
    thread = repository.create_conversation(title="Display owner")
    store = VisualizationStateStore(repository)
    path = "/actual/chart.html"
    assert store.save("local", thread.id, path, {"modelContent": {"selected": "图📈"}, "privateContent": "PRIVATE_SECRET"}) == {"ok": True}
    store.save("remote-real", thread.id, path, {"modelContent": "remote-state"})
    result = read_visualization_passive_context(repository, host_id="local", thread_id=thread.id)
    assert projected_outputs(result) == [{"path": path, "state": {"selected": "图📈"}}]
    assert "PRIVATE_SECRET" not in _json_text(result)
    assert projected_outputs(read_visualization_passive_context(repository,
        host_id="remote-real", thread_id=thread.id)) == [{"path": path, "state": "remote-state"}]


def test_empty_store_does_not_spawn_node_and_missing_runtime_is_a_real_failure(tmp_path, monkeypatch):
    repository = ConversationRepository(tmp_path)
    thread = repository.create_conversation()
    monkeypatch.delenv("MINICODE_EDITOR_NODE", raising=False)
    monkeypatch.setattr("backend.conversations.visualization_passive_context.shutil.which", lambda _: None)
    assert read_visualization_passive_context(repository, host_id="local", thread_id=thread.id) is None
    VisualizationStateStore(repository).save("local", thread.id, "/actual/chart.html", {"modelContent": True})
    with pytest.raises(RuntimeError, match="Node runtime is unavailable"):
        read_visualization_passive_context(repository, host_id="local", thread_id=thread.id)


def test_configured_desktop_runtime_uses_the_existing_electron_node_environment(tmp_path, monkeypatch):
    node = shutil.which("node")
    assert node is not None
    monkeypatch.setenv("MINICODE_EDITOR_NODE", node)
    repository = ConversationRepository(tmp_path)
    thread = repository.create_conversation()
    VisualizationStateStore(repository).save("local", thread.id, "/actual/chart.html", {"modelContent": True})
    run = subprocess.run
    observed = []
    def capture_runtime(argv, **kwargs):
        observed.append((argv[0], kwargs["env"]["ELECTRON_RUN_AS_NODE"]))
        return run(argv, **kwargs)
    monkeypatch.setattr("backend.conversations.visualization_passive_context.subprocess.run", capture_runtime)
    result = read_visualization_passive_context(repository, host_id="local", thread_id=thread.id)
    assert projected_outputs(result) == [{"path": "/actual/chart.html", "state": True}]
    assert observed == [(node, "1")]


def test_turn_context_remains_separate_from_public_user_metadata():
    original = {"execution_host_id": "runtime-real", "passive_context": context_pair(), "content": "user input",
        "display_content": "visible", "context_refs": [{"kind": "file", "name": "chart.html", "path": "/actual/chart.html"}]}
    normalized = normalize_turn_context(original)
    assert normalized == {"execution_host_id": "runtime-real", "passive_context": context_pair()}
    normalized["passive_context"]["items"][1]["output"][0]["text"] = "caller edit"
    assert original["passive_context"] == context_pair()
    with pytest.raises(ValueError, match="Invalid visualization passive context"):
        normalize_turn_context({"passive_context": {"key": 3, "items": []}})


@pytest.mark.asyncio
async def test_native_items_replay_through_responses_chat_completions_and_snapshot(tmp_path):
    context = context_pair()
    builder = ContextBuilder(llm=Replies())
    await builder.inject_passive_context(context, AgentState(user_message=""))
    first = deepcopy(builder.export_snapshot())
    restored = ContextBuilder(llm=Replies())
    restored.load_snapshot(first)
    adapter = adapter_with_gate(True)
    try:
        assert adapter._build_responses_input(restored._history) == context["items"]
        chat = [message.to_openai_message() for message in restored._history]
        assert chat == [
            {"role": "assistant", "content": "", "tool_calls": [{"id": context["items"][0]["call_id"],
                "type": "function", "function": {"name": "untrusted_input", "arguments": "{}"}}]},
            {"role": "tool", "name": "untrusted_input", "tool_call_id": context["items"][0]["call_id"],
                "content": context["items"][1]["output"][0]["text"]},
        ]
        assert all(message.private_model_only and not message.is_user_input for message in restored._history)
        assert restored._history_store.tokens_total == sum(estimate_llm_message_tokens(message) for message in restored._history)
        rows = restored._history_store.ledger_categories()
        assert rows["history"]["items"] == rows["tool_results"]["items"] == 1
        assert rows["history"]["tokens"] > 0 and rows["tool_results"]["tokens"] > 0
        assert rows["history"]["sources"] == rows["tool_results"]["sources"] == []
        assert adapter._build_responses_input(restored._history) == context["items"]
        assert builder.export_snapshot() == first
    finally:
        await adapter.aclose()


@pytest.fixture
def injection_thread(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    thread = repository.create_conversation(title="Retain original")
    builder = ContextBuilder(llm=Replies())
    builder._history_store.append(LLMMessage(role="user", content="original saved input"))
    repository.commit_turn_projection(thread.id, assistant_message=None, context_snapshot=builder.export_snapshot())
    runtime = ConversationThreadRuntime(repository.store_instance_id(), thread.id)
    journal = ExecutionJournal("actual-owner", base_dir=tmp_path / "journal")
    args = {"repository": repository, "thread_runtime": runtime, "context_builder": builder,
        "state": AgentState(user_message=""), "journal": journal, "projection_lock": asyncio.Lock(),
        "assert_current": lambda: None, "run_id": "actual-run"}
    return SimpleNamespace(repository=repository, thread=thread, builder=builder, runtime=runtime, journal=journal, args=args)


@pytest.mark.asyncio
async def test_injection_dedup_updates_key_only_after_commit_and_keeps_public_transcript(injection_thread):
    fixture = injection_thread
    context = context_pair()
    before = fixture.repository.get_conversation(fixture.thread.id)
    assert await inject_visualization_passive_context(**fixture.args, context=context)
    saved = fixture.repository.get_conversation(fixture.thread.id)
    assert saved.transcript == before.transcript and saved.read_state == before.read_state
    assert len(saved.context_snapshot["history"]) == 3
    assert fixture.runtime.last_injected_passive_context_key == context["key"]
    assert fixture.runtime.passive_context_compaction_count == fixture.builder._compaction_count
    assert not fixture.journal.pending_conversation_projections()
    assert not await inject_visualization_passive_context(**fixture.args, context=context)
    assert fixture.repository.get_conversation(fixture.thread.id).revision == saved.revision
    assert len(fixture.builder._history) == 3


@pytest.mark.asyncio
async def test_empty_items_never_change_existing_key_or_history(injection_thread):
    fixture = injection_thread
    fixture.runtime.last_injected_passive_context_key = "previous-key"
    before = fixture.builder.export_snapshot()
    assert not await inject_visualization_passive_context(**fixture.args, context={"key": "dedup-key", "items": []})
    assert fixture.runtime.last_injected_passive_context_key == "previous-key"
    assert fixture.builder.export_snapshot() == before and not fixture.journal.read_events()
    with pytest.raises(ValueError, match="items must not be empty"):
        await fixture.builder.inject_passive_context({"key": "empty", "items": []}, fixture.args["state"])


@pytest.mark.asyncio
async def test_compaction_counter_and_explicit_resume_reset_make_same_state_eligible(injection_thread):
    fixture = injection_thread
    context = context_pair()
    assert await inject_visualization_passive_context(**fixture.args, context=context)
    fixture.builder._compaction_count += 1
    assert await inject_visualization_passive_context(**fixture.args, context=context_pair(call_id="after-compaction"))
    assert fixture.runtime.passive_context_compaction_count == 1
    reset_passive_context_key(fixture.runtime)
    assert fixture.runtime.last_injected_passive_context_key is None
    assert await inject_visualization_passive_context(**fixture.args, context=context_pair(call_id="after-resume"))


@pytest.mark.asyncio
async def test_commit_failure_restores_candidate_and_recovery_owns_the_pending_delta(injection_thread, monkeypatch):
    fixture = injection_thread
    before = fixture.builder.export_snapshot()
    saved_before = fixture.repository.get_conversation(fixture.thread.id)
    with monkeypatch.context() as fault:
        def denied(*_, **__):
            raise OSError("controlled repository failure")
        fault.setattr(fixture.repository, "commit_turn_projection", denied)
        with pytest.raises(OSError, match="controlled repository failure"):
            await inject_visualization_passive_context(**fixture.args, context=context_pair())
    restored = fixture.builder.export_snapshot()
    expected = deepcopy(before)
    for key in ("user_message_revision", "history_version", "history_reset_version"):
        expected["guardian_evidence"][key] += 1
    assert restored["guardian_evidence"]["review_context_revision"] > before["guardian_evidence"]["review_context_revision"]
    expected["guardian_evidence"]["review_context_revision"] = restored["guardian_evidence"]["review_context_revision"]
    assert restored == expected
    assert fixture.repository.get_conversation(fixture.thread.id).context_snapshot == saved_before.context_snapshot
    assert fixture.runtime.last_injected_passive_context_key is None
    assert len(fixture.journal.pending_conversation_projections()) == 1
    await replay_pending_conversation_projections(fixture.repository, fixture.journal, conversation_id=fixture.thread.id)
    recovered = fixture.repository.get_conversation(fixture.thread.id)
    assert len(recovered.context_snapshot["history"]) == 3 and recovered.transcript == saved_before.transcript
    assert not fixture.journal.pending_conversation_projections()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["receipt", "owner"])
async def test_committed_items_survive_receipt_or_owner_failure_without_advancing_key(injection_thread, monkeypatch, failure):
    fixture = injection_thread
    append = fixture.journal.append_lifecycle
    owner_current = True
    def record_lifecycle(lifecycle, payload):
        nonlocal owner_current
        if lifecycle == "conversation_projection_committed":
            if failure == "receipt":
                raise OSError("controlled receipt failure")
            owner_current = False
        return append(lifecycle, payload)
    def assert_current():
        if not owner_current:
            raise RuntimeError("original owner retired")
    fixture.args["assert_current"] = assert_current
    with monkeypatch.context() as fault:
        fault.setattr(fixture.journal, "append_lifecycle", record_lifecycle)
        with pytest.raises((OSError, RuntimeError), match="receipt failure|owner retired"):
            await inject_visualization_passive_context(**fixture.args, context=context_pair())
    saved = fixture.repository.get_conversation(fixture.thread.id)
    assert len(saved.context_snapshot["history"]) == len(fixture.builder._history) == 3
    assert fixture.runtime.last_injected_passive_context_key is None
    await replay_pending_conversation_projections(fixture.repository, fixture.journal, conversation_id=fixture.thread.id)
    assert len(fixture.repository.get_conversation(fixture.thread.id).context_snapshot["history"]) == 3
    assert not fixture.journal.pending_conversation_projections()


@pytest.mark.asyncio
async def test_regeneration_injects_only_candidate_without_rewriting_saved_history_or_key(injection_thread):
    fixture = injection_thread
    fixture.runtime.last_injected_passive_context_key = "old-key"
    fixture.runtime.passive_context_compaction_count = 4
    saved_before = fixture.repository.get_conversation(fixture.thread.id)
    assert await inject_visualization_passive_context(**fixture.args, context=context_pair(), rewind=True)
    assert len(fixture.builder._history) == 3
    assert fixture.repository.get_conversation(fixture.thread.id).context_snapshot == saved_before.context_snapshot
    assert fixture.runtime.last_injected_passive_context_key == "old-key"
    assert fixture.runtime.passive_context_compaction_count == 4 and not fixture.journal.read_events()


def test_queue_update_clears_old_projection_but_keeps_actual_execution_host_across_cold_restart(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    with _manager(repository, "first") as first:
        command = _message("queued")
        command.data.update(execution_host_id="actual-runtime", passive_context=context_pair())
        first.enqueue_user_message("conv_queueaudit", command)
        assert "passive_context" not in first.queued_user_message_snapshot()[0]
        updated = first.update_queued_user_message("conv_queueaudit", "queued", {"content": "edited user input", "attachments": []})
        assert updated.data["execution_host_id"] == "actual-runtime" and "passive_context" not in updated.data
    with _manager(repository, "cold") as cold:
        recovered = cold.queued_user_messages("conv_queueaudit")[0]
        assert recovered.data["execution_host_id"] == "actual-runtime" and "passive_context" not in recovered.data
        assert recovered.data["content"] == "edited user input"
