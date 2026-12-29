from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from backend.agent.answer_commit_projection import build_answer_commit_projection
from backend.agent.context import ContextBuilder
from backend.agent.loop_process_events import model_process_text_event
from backend.agent.message import AgentEvent
from backend.agent.provider_attempt import ProviderAttempt
from backend.agent.provider_protocol import provider_raw_for_projection
from backend.agent.provider_stream_settlement import settle_provider_stream
from backend.agent.provider_text_projection import finish_provider_text_item, project_provider_text_chunk
from backend.agent.state import AgentState
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.agent.stream_sanitizer import ThinkingStreamSanitizer
from backend.conversations.repository import ConversationRepository
from backend.llm.base import StreamEvent, StreamEventType, UsageInfo


def test_memory_citation_survives_hidden_text_settlement_and_cold_transcript(tmp_path, monkeypatch):
    sanitizer = ThinkingStreamSanitizer()
    markup = "<minicode-memory-citation><citation_entries>MEMORY.md:2-4|note=[owned memory]</citation_entries><rollout_ids>rollout-owned</rollout_ids></minicode-memory-citation>"
    visible = sanitizer.feed("Answer. " + markup) + sanitizer.finish()
    assert "citation_entries" not in visible
    raw = {"finish_reason": "stop"}
    used = []
    context = ContextBuilder(memory_manager=SimpleNamespace(
        record_citation_usage=lambda ids: used.extend(ids) or 1,
    ))
    attempt = ProviderAttempt(iteration_id="citation-turn", retry_index=0,
        span_id="citation-provider", started_at=0)
    sampled_usage = Mock(wraps=context.record_actual_usage)
    monkeypatch.setattr(context, "record_actual_usage", sampled_usage)
    async def close(*args, **kwargs): pass
    async def run():
        return [item async for item in settle_provider_stream(
            retry_budget_boundary=None, budget_runtime=SimpleNamespace(), turn_kernel=SimpleNamespace(close_provider_attempt=close),
            provider_attempt=attempt, finish_reason="stop", provider_stream_steered=False, rebuild_context_and_retry=False,
            state=AgentState(user_message="continue"), pending_tool_calls=[], provider_raw_done=raw, provider_done=True,
            visible_text_sanitizer=sanitizer, stream_state=SimpleNamespace(finish_reason="stop"), stream_text=SimpleNamespace(sanitize=lambda scrub: None),
            context_builder=context, usage=UsageInfo(), turn_usage=UsageInfo(),
        )]
    asyncio.run(run())
    sampled_usage.assert_called_once_with(None, provider_raw=raw,
        includes_reasoning=None, spending_already_recorded=False)
    projected = provider_raw_for_projection(raw)
    assert used == ["rollout-owned"]
    assert projected["memory_citation"]["entries"][0]["line_start"] == 2
    repo = ConversationRepository(tmp_path / "conversations")
    record = repo.create_conversation(transcript=[{"id": "reply", "role": "assistant", "content": visible,
        "blocks": [{"type": "text", "content": visible, "providerRaw": raw}]}])
    cold = ConversationRepository(tmp_path / "conversations").get_conversation(record.id)
    assert cold.transcript[0]["blocks"][0]["providerRaw"]["memory_citation"] == projected["memory_citation"]


def test_memory_citation_projection_does_not_admit_arbitrary_objects_or_fields():
    projected = provider_raw_for_projection({"memory_citation": {
        "entries": [{"path": "MEMORY.md", "line_start": 1, "line_end": 3, "note": "kept", "prompt": "private"},
                    {"path": {"prompt": "private"}, "line_start": 1, "line_end": 3}],
        "rollout_ids": ["rollout", {"password": "private"}], "headers": {"private": "secret"},
    }})
    assert projected["memory_citation"] == {"entries": [{"path": "MEMORY.md", "line_start": 1, "line_end": 3, "note": "kept"}], "rollout_ids": ["rollout"]}


@pytest.mark.asyncio
async def test_w5ag2_03_unparseable_memory_citation_bodies_are_hidden_from_public_text():
    async def run_projection(raw: str):
        stream, text = StreamAttemptState(), StreamTextState(iteration_id="audit-citation")
        sanitizer = ThinkingStreamSanitizer()
        common = dict(
            stream_state=stream,
            stream_text=text,
            visible_text_sanitizer=sanitizer,
            live_text_streaming=True,
            awaiting_trailing_done=False,
            process_event_factory=model_process_text_event,
        )
        projected = []
        for chunk in (raw[:15], raw[15:]):
            ev = StreamEvent(type=StreamEventType.TEXT_CHUNK, content=chunk, phase="final_answer", item_id="cit-msg")
            projected.extend(
                [
                    e
                    async for e in project_provider_text_chunk(ev, provider_raw_final_text=stream.raw_final_text, **common)
                    if isinstance(e, AgentEvent)
                ]
            )
        projected.extend([e async for e in finish_provider_text_item(**common)])
        final = text.final_candidate_text
        commit = build_answer_commit_projection(
            stream_text=text,
            final_text=final,
            finish_reason="completed",
            provider_raw={},
            degraded_reason="",
        )
        projected.extend(commit.text_events)
        completed_texts = [e.data["item"].get("text") for e in projected if e.type == "item.completed"]
        return final, sanitizer.citations, completed_texts

    valid_body = "<rollout_ids>\nr1\n</rollout_ids>"
    for raw in (
        "Answer<oai-mem-citation>source",
        "Answer<oai-mem-citation><citation_entries>broken</citation_entries></oai-mem-citation>",
        "Answer<oai-mem-citation>plain</minicode-memory-citation>trailing",
    ):
        final, cits, completed = await run_projection(raw)
        assert final == "Answer"
        assert completed == ["Answer"]
        assert cits == []

    # Cross-tag close delimiter must never close an <oai-mem-citation> early;
    # trailing prose after the wrong closer stays hidden through EOF auto-close.
    final, cits, completed = await run_projection(
        "Answer<oai-mem-citation><rollout_ids>x</rollout_ids></minicode-memory-citation>After"
    )
    assert final == "Answer"
    assert completed == ["Answer"]
    assert len(cits) == 1 and "<rollout_ids>x</rollout_ids>" in cits[0]

    for raw in (
        f"Answer<oai-mem-citation>{valid_body}</oai-mem-citation>",
        f"Answer<oai-mem-citation>{valid_body}",
    ):
        final, cits, completed = await run_projection(raw)
        assert final == "Answer"
        assert completed == ["Answer"]
        assert cits == [valid_body]

    # Incomplete open tag prefix remains literal text.
    final, cits, completed = await run_projection("Answer<oai-mem-")
    assert final == "Answer<oai-mem-"
    assert completed == ["Answer<oai-mem-"]
    assert cits == []
