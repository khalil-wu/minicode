"""Ordinary Codex initial context owns one canonical, durable history slot.

Fixed source 37103d7f: session/mod.rs:5044-5071,5106-5111,5350-5352,5509+
and compact.rs:270-307,431-438,655-714. Real HTTP coverage is recorded in
the stage-2 same-process AppServer observer; these tests exercise lifecycle
boundaries that the three-request observer cannot distinguish by counts.
"""
from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace

import pytest

from backend.agent.context import (
    COMPACTION_SUMMARY_PREFIX,
    ContextBuilder,
    clone_context_builder,
)
from backend.agent.state import AgentState
from backend.conversations.context_delta import apply_context_snapshot_delta
from backend.llm.base import LLMMessage
from backend.llm.responses_input import agent_message_response_item

TEXT_A = "  INITIAL_A_原字节\r\n"
TEXT_B = "  INITIAL_B_原字节\r\n"
TEXT_C = "ACCEPTED_WHILE_COMPACTING_MUST_WAIT"
KIND = "generic.developer_instructions"
SOURCE = {"provenance": {"type": "developer_instructions", "from_additional_requirements": False}}
REFERENCE = {"turn_id": "captured-A", "model": "fixture-model"}


def slots(messages):
    return [(message, part) for message in messages if message.role == "developer"
        for part in message.annotated_content or () if part.kind == KIND]


def slot_texts(messages):
    return [part.content["text"] for _, part in slots(messages)]


class SummaryModel:
    def __init__(self, before_response=None):
        self.requests = []
        self.before_response = before_response

    async def simple_chat(self, messages, *, max_tokens=None):
        self.requests.append(deepcopy(messages))
        if self.before_response is not None:
            self.before_response()
        return "Source-backed replacement summary."


@pytest.mark.asyncio
@pytest.mark.parametrize("text", [TEXT_A, " \t\r\n", "", None])
async def test_admission_owns_exact_initial_bytes_once_and_budget_projection_is_read_only(text):
    builder = ContextBuilder(developer_instructions=text)
    state = AgentState(user_message="First real input")
    before = builder.export_snapshot()
    revision = builder._history_store.revision
    budget = builder._render_budget_messages(state, None)
    assert slot_texts(budget) == ([text] if text else [])
    if text:
        assert budget[0].role == "system" and slots(budget)[0][0] is budget[1]
    assert builder.export_snapshot()["history"] == before["history"]
    assert builder._history_store.revision == revision
    admitted = await builder.start_turn(state.user_message, state)
    initial = [message for message, _ in slots(builder._history)]
    assert len(initial) == int(bool(text))
    if initial:
        message = initial[0]
        assert builder._history.index(message) < builder._history.index(admitted)
        assert message.content.encode() == text.encode()
        assert message.annotated_content[0].metadata == SOURCE
        assert message.content_kind == "" and message.content_metadata == {}
        assert message.accepted_input is None and not message.is_user_input
        assert isinstance(message.message_metadata["create_time"], float)
    for user in [state.user_message, "Second real input"]:
        active = state if user == state.user_message else AgentState(user_message=user)
        if active is not state:
            await builder.start_turn(user, active)
        request = await builder.build(active)
        assert slot_texts(request) == ([text] if text else [])
        if text:
            assert request[0].role == "system" and slots(request)[0][0] is request[1]
        assert slot_texts(builder._history) == ([text] if text else [])


@pytest.mark.asyncio
async def test_steady_state_keeps_A_and_local_replacement_uses_captured_B_after_settings_move_to_C():
    first = ContextBuilder(developer_instructions=TEXT_A)
    state = AgentState(user_message="Real user constraint")
    await first.start_turn(state.user_message, state)
    first._reference_context_item = deepcopy(REFERENCE)
    first.append_assistant("Existing work")
    model = SummaryModel()
    builder = ContextBuilder(llm=model, developer_instructions=TEXT_B)
    builder.load_snapshot(first.export_snapshot())
    steady = AgentState(user_message="Continue")
    await builder.start_turn(steady.user_message, steady)
    request = await builder.build(steady)
    assert slot_texts(request) == [TEXT_A]
    assert slot_texts(builder._render_budget_messages(steady, None)) == [TEXT_A]
    # A provider await can overlap later settings, but not change this
    # replacement's captured initial context (source session test 11532+).
    model.before_response = lambda: setattr(builder, "_developer_instructions", TEXT_C)
    await builder.compact(manual=True)
    assert slot_texts(model.requests[0]) == [TEXT_A]
    assert slot_texts(builder._history) == [TEXT_B]
    assert not any(message.content == TEXT_A for message in builder._history)
    last_user = max(index for index, message in enumerate(builder._history) if message.is_user_input)
    assert builder._history[last_user - 1].content == TEXT_B
    assert builder._history[-1].content.startswith(COMPACTION_SUMMARY_PREFIX)
    assert [message.content for message in builder._history if message.is_user_input] == ["Real user constraint", "Continue"]
    after = await builder.build(AgentState(user_message="Continue"))
    assert slot_texts(after) == [TEXT_B]
    assert TEXT_C not in [message.content for message in after]
    # compact.rs:655-714 re-inserts the full initial context immediately
    # before the last real user. The prior user stays ahead of that context.
    for projection in [after, builder._render_budget_messages(steady, None)]:
        assert projection[0].role == "system"
        assert projection[1].is_user_input and projection[1].content == "Real user constraint"
        assert slots(projection)[0][0] is projection[2]
        mode, = [i for i, m in enumerate(projection) if m.content_kind == "collaboration_mode.instructions"]
        last, = [i for i, m in enumerate(projection) if m.is_user_input and m.content == "Continue"]
        assert 2 < mode < last


@pytest.mark.asyncio
@pytest.mark.parametrize("initial", [None, ""])
async def test_new_config_does_not_bypass_a_reference_without_an_ordinary_slot(initial):
    builder = ContextBuilder(developer_instructions=initial, llm=SummaryModel())
    await builder.start_turn("Original input", AgentState(user_message="Original input"))
    builder._reference_context_item = deepcopy(REFERENCE)
    builder._developer_instructions = TEXT_B
    state = AgentState(user_message="Second input")
    await builder.start_turn(state.user_message, state)
    assert not slots(await builder.build(state))
    assert not slots(builder._render_budget_messages(state, None))
    await builder.compact(manual=True)
    assert not slots(builder._llm.requests[0])
    assert slot_texts(builder._history) == [TEXT_B]
    assert slot_texts(await builder.build(state)) == [TEXT_B]


@pytest.mark.asyncio
@pytest.mark.parametrize("recent_count", [0, 1, 2, 20])
async def test_canonical_slot_survives_snapshot_full_partial_clone_and_recovery_delta(recent_count):
    builder = ContextBuilder(developer_instructions=TEXT_A)
    builder.prepare_recovery_snapshot()
    before, revision = builder.capture_recovery_snapshot()
    state = AgentState(user_message="Admitted input exactly once")
    admitted = await builder.start_turn(state.user_message, state)
    builder.record_turn_admission("accepted-input", {"run_id": "captured-A",
        "history_start": 0, "history_end": len(builder._history)})
    builder._reference_context_item = deepcopy(REFERENCE)
    initial, = [message for message, _ in slots(builder._history)]
    initial.message_metadata["turn_id"] = "captured-A"
    admitted.accepted_input = {"single_text": True, "model_item_id": "admitted-A"}
    builder.append_assistant("Completed answer")
    snapshot = builder.export_snapshot()
    frozen = deepcopy(snapshot)
    delta, _ = builder.export_snapshot_delta(before, since_revision=revision)
    recovered = apply_context_snapshot_delta(before, delta)
    owned_recovery, _ = builder.capture_recovery_snapshot()
    assert recovered["history"] == snapshot["history"] == owned_recovery["history"]
    full = ContextBuilder(developer_instructions=TEXT_B)
    full.load_snapshot(recovered)
    partial = ContextBuilder(developer_instructions=TEXT_B)
    pending = partial.load_snapshot_partial(snapshot, recent_history_count=recent_count)
    partial.prepend_history_messages(ContextBuilder._deserialize_normalized_history(pending))
    cloned = clone_context_builder(full)
    for restored in [full, partial, cloned]:
        assert restored.export_snapshot()["history"] == snapshot["history"]
        request = await restored.build(AgentState(user_message="Continue"))
        assert slot_texts(request) == [TEXT_A]
        message, part = slots(request)[0]
        assert request[0].role == "system" and request[1] is message
        assert part.metadata == SOURCE and part.content["text"].encode() == TEXT_A.encode()
        assert message.message_metadata["turn_id"] == "captured-A"
        assert [m.accepted_input for m in restored._history if m.is_user_input] == [admitted.accepted_input]
    assert snapshot == frozen


@pytest.mark.asyncio
async def test_rollback_removes_the_whole_initial_admission_then_retry_records_it_once():
    builder = ContextBuilder(developer_instructions=TEXT_A)
    before = builder.export_snapshot()
    state = AgentState(user_message="Retry exact input")
    await builder.start_turn(state.user_message, state)
    assert slot_texts(builder._history) == [TEXT_A]
    builder.load_snapshot(before)
    assert builder._history == []
    await builder.start_turn(state.user_message, state)
    assert slot_texts(await builder.build(state)) == [TEXT_A]
    assert len([m for m in builder._history if m.is_user_input]) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("has_reference", [False, True])
async def test_legacy_snapshot_never_infers_original_provenance_from_developer_looking_user_text(has_reference):
    snapshot = {"history": [{"role": "user", "content": TEXT_A, "is_user_input": True}]}
    if has_reference:
        snapshot["reference_context_item"] = deepcopy(REFERENCE)
    builder = ContextBuilder(developer_instructions=TEXT_B, llm=SummaryModel())
    builder.load_snapshot(snapshot)
    state = AgentState(user_message="Continue legacy")
    await builder.start_turn(state.user_message, state)
    assert slot_texts(await builder.build(state)) == ([] if has_reference else [TEXT_B])
    assert builder._history[0].content == TEXT_A and builder._history[0].is_user_input
    assert builder._history[0].annotated_content is None
    await builder.compact(manual=True)
    assert slot_texts(builder._history) == [TEXT_B]
    assert any(m.content == TEXT_A and m.is_user_input for m in builder._history)


@pytest.mark.asyncio
async def test_explicit_legacy_scalar_slot_is_retained_without_a_second_producer():
    builder = ContextBuilder(developer_instructions=TEXT_B)
    builder.load_snapshot({"history": [{"role": "developer", "content": TEXT_A,
        "content_kind": KIND, "content_metadata": {**SOURCE, "turn_id": "old-origin"}}]})
    state = AgentState(user_message="Continue retained slot")
    await builder.start_turn(state.user_message, state)
    request = await builder.build(state)
    assert not slots(request)
    assert [m.content for m in request if m.content_kind == KIND] == [TEXT_A]
    assert request[1].content_kind == KIND


def test_initial_and_replacement_producer_stamp_only_the_captured_turn():
    builder = ContextBuilder(developer_instructions=TEXT_A)
    builder._tool_execution_context = SimpleNamespace(turn_id="captured-step")
    initial = builder._ordinary_developer_context()
    assert initial.message_metadata == {"turn_id": "captured-step"}
    builder._tool_execution_context = SimpleNamespace(turn_id="later-step")
    assert initial.message_metadata == {"turn_id": "captured-step"}
    assert slot_texts([initial]) == [TEXT_A]


@pytest.mark.asyncio
async def test_agent_admission_records_initial_context_before_the_owned_agent_input():
    builder = ContextBuilder(developer_instructions=TEXT_A)
    item = agent_message_response_item(author="/root", recipient="/root/worker",
        content="Inspect actual evidence", trigger_turn=True)
    state = AgentState(user_message="", prompt_context={"agent_input_messages": [{
        "content": "Inspect actual evidence", "provider_items": [item],
    }]})
    admitted = await builder.start_turn("", state)
    assert slot_texts(builder._history) == [TEXT_A]
    assert builder._history.index(slots(builder._history)[0][0]) < builder._history.index(admitted)
    assert admitted.input_origin == "agent" and admitted.provider_items == [item]
    assert slot_texts(await builder.build(state)) == [TEXT_A]


@pytest.mark.asyncio
async def test_passive_pairs_and_build_without_user_input_share_the_canonical_producer():
    builder = ContextBuilder(developer_instructions=TEXT_A)
    state = AgentState(user_message="")
    assert await builder.start_turn("", state) is None
    assert not builder._history
    pair = {"key": "fixture", "items": [
        {"type": "function_call", "name": "untrusted_input", "call_id": "passive-source", "arguments": "{}"},
        {"type": "function_call_output", "call_id": "passive-source",
            "output": [{"type": "input_text", "text": "Owned passive evidence"}]},
    ]}
    await builder.inject_passive_context(pair, state)
    for _ in range(2):
        assert slot_texts(await builder.build(state)) == [TEXT_A]
    assert builder._history[0].annotated_content[0].metadata == SOURCE
    assert [m.tool_call_id for m in builder._history if m.role == "tool"] == ["passive-source"]
    assert not any(m.is_user_input for m in builder._history)
    direct = ContextBuilder(developer_instructions=TEXT_A)
    assert slot_texts(await direct.build(AgentState(user_message=""))) == [TEXT_A]
    assert slot_texts(direct._history) == [TEXT_A]


@pytest.mark.asyncio
async def test_history_selector_retains_formal_attribution_without_releasing_untyped_legacy_prefix():
    builder = ContextBuilder(developer_instructions=TEXT_B)
    legacy = LLMMessage(role="developer", content=TEXT_A)
    formal = builder._ordinary_developer_context()
    builder._history_store.append(legacy)
    builder._history_store.append(formal)
    state = AgentState(user_message="Keep the admitted source context")
    await builder.start_turn(state.user_message, state)
    request = await builder.build(state)
    assert slot_texts(request) == [TEXT_B]
    assert not any(message is legacy for message in request)
    assert any(message is legacy for message in builder._history)
    assert any(message is formal for message in request)


@pytest.mark.asyncio
@pytest.mark.parametrize("retained_output", [False, True])
async def test_local_replacement_keeps_initial_context_before_retained_output_or_summary_fallback(retained_output):
    builder = ContextBuilder(developer_instructions=TEXT_B, llm=SummaryModel())
    builder._history_store.append(LLMMessage(role="user", content=COMPACTION_SUMMARY_PREFIX + "Prior summary"))
    if retained_output:
        builder._history_store.append(LLMMessage(role="tool", name="client_evidence", client_authored=True,
            content="Actual retained standalone output", content_metadata={"retain": True}))
    await builder.compact(manual=True)
    assert slot_texts(builder._history) == [TEXT_B]
    assert builder._history[0].content == TEXT_B
    assert builder._history[-1].content.startswith(COMPACTION_SUMMARY_PREFIX)
    if retained_output:
        assert builder._history[1].content == "Actual retained standalone output"
        assert builder._history[1].client_authored and builder._history[1].content_metadata["retain"]
