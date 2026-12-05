"""Production sanitizer, text projection and final commit helpers; no UI/provider.

Invalid citation bodies are inert fixture data. This exercises visible text,
not memory retrieval, usage attribution, or a full Agent turn.
"""
import asyncio
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from backend.agent.answer_commit_projection import build_answer_commit_projection
from backend.agent.loop_process_events import model_process_text_event
from backend.agent.message import AgentEvent
from backend.agent.provider_text_projection import finish_provider_text_item, project_provider_text_chunk
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.agent.stream_sanitizer import ThinkingStreamSanitizer
from backend.llm.base import StreamEvent, StreamEventType


async def scenario(name: str, raw: str) -> dict:
    stream, text = StreamAttemptState(), StreamTextState(iteration_id="audit-citation")
    sanitizer = ThinkingStreamSanitizer()
    common = dict(stream_state=stream, stream_text=text, visible_text_sanitizer=sanitizer,
        live_text_streaming=True, awaiting_trailing_done=False, process_event_factory=model_process_text_event)
    projected = []
    # Split the opening tag across provider chunks to include its real buffer path.
    for chunk in (raw[:15], raw[15:]):
        event = StreamEvent(type=StreamEventType.TEXT_CHUNK, content=chunk,
            phase="final_answer", item_id="citation-message")
        projected.extend([e async for e in project_provider_text_chunk(event,
            provider_raw_final_text=stream.raw_final_text, **common) if isinstance(e, AgentEvent)])
    projected.extend([e async for e in finish_provider_text_item(**common)])
    final = text.final_candidate_text
    projection = build_answer_commit_projection(stream_text=text, final_text=final,
        finish_reason="completed", provider_raw={}, degraded_reason="")
    projected.extend(projection.text_events)
    return {"case": name, "input": raw, "selected_final_answer": final,
        "extracted_citations": sanitizer.citations,
        "public_completed_texts": [e.data["item"].get("text") for e in projected if e.type == "item.completed"]}


async def main():
    valid = "<rollout_ids>\nr1\n</rollout_ids>"
    cases = [
        await scenario("invalid_body_at_eof", "Answer<oai-mem-citation>source"),
        await scenario("invalid_closed_body", "Answer<oai-mem-citation><citation_entries>broken</citation_entries></oai-mem-citation>"),
        await scenario("valid_closed_control", "Answer<oai-mem-citation>" + valid + "</oai-mem-citation>"),
        await scenario("valid_eof_control", "Answer<oai-mem-citation>" + valid),
    ]
    assert all("<oai-mem-citation>" in c["selected_final_answer"] for c in cases[:2])
    assert all(c["selected_final_answer"] == "Answer" for c in cases[2:])
    assert all(c["public_completed_texts"] == [c["selected_final_answer"]] for c in cases)
    result = {"scope": "real sanitizer + text/final commit helpers, no provider/UI/full Agent", "cases": cases}
    Path(__file__).with_suffix(".json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))


asyncio.run(main())
