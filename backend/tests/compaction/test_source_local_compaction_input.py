"""Source compact.rs records history and then its synthesized user input."""
from __future__ import annotations

import asyncio
from copy import deepcopy
import dataclasses
import hashlib
import json
from pathlib import Path

import pytest

from backend.agent.codex_prompts import CODEX_SUMMARIZATION_PROMPT, CODEX_SUMMARY_PREFIX
from backend.agent.context import COMPACTION_SUMMARY_PREFIX, ContextBuilder, _extract_compaction_summary
from backend.llm.base import LLMMessage, LLMTurnContext, StreamEvent, StreamEventType, ToolCallEvent, UsageInfo


def test_local_compact_resources_preserve_the_pinned_source_bytes():
    resources = Path(__file__).parents[2] / "agent" / "codex_prompt_resources"
    expected = {
        "compact-prompt.md": "ab0c334d4faca17e3afbb9b16967c1b2fdcc7242a9a0880af57949fa236d6d07",
        "compact-summary-prefix.md": "e9b088e794a6bb9082ac053fcc760bd818d7e720ee4bcdc72c6e480de7b7cb0e",
    }
    for name, digest in expected.items():
        assert hashlib.sha256((resources / name).read_bytes()).hexdigest() == digest
    assert CODEX_SUMMARY_PREFIX + "\n" == COMPACTION_SUMMARY_PREFIX


@pytest.mark.parametrize("custom,focus,expected", [
    (None, "", CODEX_SUMMARIZATION_PROMPT),
    ("Configured compact input", "", "Configured compact input"),
    ("Configured compact input", "Manual compact input", "Manual compact input"),
])
def test_actual_typed_history_and_previous_summary_reach_the_summary_model(custom, focus, expected):
    class Model:
        received = None

        async def simple_chat(self, messages, *, max_tokens=None):
            self.received = deepcopy(messages)
            # Providers receive owned copies; their normalization cannot alter
            # the canonical conversation or its tool/media evidence.
            messages[1].content = "provider mutation"
            messages[3].tool_calls[0].arguments.clear()
            return "Preserved the task."

    previous = LLMMessage(role="user", content=COMPACTION_SUMMARY_PREFIX + "Prior work")
    user = LLMMessage(role="user", content="Keep original evidence", is_user_input=True,
        images=[{"media_type": "image/png", "data": "iVBORw0KGgo="}],
        attachment_refs=[{"artifact_id": "owned-image", "file_name": "evidence.png"}])
    call = LLMMessage(role="assistant", content="", tool_calls=[
        ToolCallEvent(id="source-call", name="exec_command", arguments={"cmd": "cat evidence.txt"})])
    result = LLMMessage(role="tool", content="Actual command output", tool_call_id="source-call", name="exec_command")
    history = [previous, user, call, result]
    before = [dataclasses.asdict(message) for message in history]
    model = Model()
    builder = ContextBuilder(llm=model, base_instructions="Original base", compact_prompt=custom)
    assert asyncio.run(builder._summarize_early(history, focus=focus)) == "Preserved the task."
    assert model.received[0].role == "system" and model.received[0].content == "Original base"
    assert [dataclasses.asdict(message) for message in model.received[1:-1]] == before
    assert model.received[-1].role == "user" and model.received[-1].content == expected
    assert [dataclasses.asdict(message) for message in history] == before


def test_old_snapshots_remain_readable_without_generating_retired_wrappers():
    old = "The conversation history before this point was compacted into the following summary:\n\n<summary>\nPrior work\n</summary>"
    assert _extract_compaction_summary(old) == "Prior work"
    assert _extract_compaction_summary(COMPACTION_SUMMARY_PREFIX + "Prior work") == "Prior work"


def test_local_compaction_uses_normal_http_model_reasoning_cache_and_accounting():
    from backend.config import LLMSettings
    from backend.llm.model_request_policy import ModelRequestPolicy
    from backend.llm.openai_adapter import OpenAIAdapter
    from backend.tests.compaction.test_manual_compaction_model_lifetime import CompactEndpoint

    async def scenario(endpoint):
        model = OpenAIAdapter(LLMSettings(api_key="fixture-key", provider="openai", base_url=endpoint.url,
            model="gpt-5.1", small_fast_model="small-model-must-not-be-used", wire_api="responses",
            reasoning_effort="high", reasoning_effort_levels=("low", "medium", "high"),
            prompt_cache_retention="24h", responses_websocket=False, native_compaction=False))
        model.apply_model_request_policy(ModelRequestPolicy(model="gpt-5.1", service_tier="priority",
            service_tiers=("priority",), reasoning_summary="auto", final_output_json_schema={"type": "object"}))
        turn = LLMTurnContext()
        builder = ContextBuilder(llm=model, conversation_id="source-thread", base_instructions="Source base")
        builder.bind_llm_turn_context(turn)
        history = [LLMMessage(role="user", content="Current actual request", is_user_input=True),
            LLMMessage(role="assistant", tool_calls=[ToolCallEvent("native-exec", "exec_command", {"cmd": "pwd"})]),
            LLMMessage(role="tool", content="/actual/workspace", name="exec_command", tool_call_id="native-exec")]
        metadata = {"session_id": "root-session", "thread_id": "source-thread", "turn_id": "source-turn",
            "run_id": "source-turn", "_source_hosted_web_search_tool": {"type": "web_search"},
            "_source_responses_metadata": {"window_id": "source-window", "root_turn_id": "root-turn"}}
        try:
            assert "Retained actual user constraints" in await builder._summarize_early(history, request_metadata=metadata)
            [(path, request)] = endpoint.requests
            assert path == "/v1/responses" and request["stream"] is True
            assert request["model"] == "gpt-5.1"
            assert request["reasoning"]["effort"] == "high"
            assert request["reasoning"]["summary"] == "auto"
            assert request["service_tier"] == "priority"
            assert request["prompt_cache_retention"] == "24h"
            assert request["prompt_cache_key"]
            assert "max_output_tokens" not in request
            assert "format" not in request.get("text", {})
            assert request["tools"] == []
            assert request["parallel_tool_calls"] is False
            assert request["client_metadata"]["session_id"] == "root-session"
            assert request["client_metadata"]["turn_id"] == "source-turn"
            source = json.loads(request["client_metadata"]["x-codex-turn-metadata"])
            assert source["request_kind"] == "compaction"
            assert request["client_metadata"]["x-codex-window-id"] == "source-window"
            assert any(item.get("call_id") == "native-exec" for item in request["input"])
            assert request["input"][-1] == {"type": "message", "role": "user",
                "content": [{"type": "input_text", "text": CODEX_SUMMARIZATION_PROMPT}]}
            assert "instructions" not in request
            base = request["input"][0]
            assert base["role"] == "developer" and base["id"].startswith("msg_")
            assert base["content"] == [{"type": "input_text", "text": "Source base"}]
            assert request["input"][1] == {"type": "message", "role": "user",
                "content": [{"type": "input_text", "text": "Current actual request"}]}
            assert (turn.usage.input_tokens, turn.usage.output_tokens) == (100, 10)
            [record] = turn.side_call_records
            assert record["operation"] == "compact" and record["status"] == "success"
            assert record["retry_count"] == 0 and len(record["requests"]) == 1
            # The final answer still retains its captured output schema.
            normal, _, _ = model._responses_request_payload(history, [], metadata)
            assert normal["parallel_tool_calls"] is True
            assert normal["text"]["format"]["schema"] == {"type": "object"}
        finally:
            await model.aclose()

    with CompactEndpoint() as endpoint:
        asyncio.run(scenario(endpoint))


@pytest.mark.parametrize("empty_last", ["", " \n"])
def test_failed_stream_attempt_is_discarded_and_last_completed_assistant_is_the_summary(monkeypatch, empty_last):
    class Model:
        _stream_max_retries = 1

        def __init__(self):
            self.calls = []
            self.closed = 0

        async def stream_chat(self, messages, tools=None, metadata=None):
            self.calls.append(deepcopy(metadata))
            assert tools == []
            try:
                if len(self.calls) == 1:
                    yield StreamEvent(type=StreamEventType.TEXT_CHUNK, item_id="abandoned", content="Failed attempt")
                    yield StreamEvent(type=StreamEventType.ERROR, content="503 service unavailable",
                        raw={"retry_after_seconds": 1, "retry_after_source": "header"})
                else:
                    yield StreamEvent(type=StreamEventType.THINKING_CHUNK, content="Private reasoning")
                    yield StreamEvent(type=StreamEventType.TEXT_CHUNK, item_id="commentary", content="Earlier message")
                    yield StreamEvent(type=StreamEventType.TEXT_CHUNK, item_id="summary", content="\nActual final summary\n")
                    yield StreamEvent(type=StreamEventType.TEXT_CHUNK, item_id="empty-final", content=empty_last)
                    yield StreamEvent(type=StreamEventType.DONE, usage=UsageInfo(input_tokens=42, output_tokens=7))
            finally:
                self.closed += 1

        async def side_query(self, *_args, **_kwargs):
            raise AssertionError("Local compaction cannot use the auxiliary model owner")

    delays = []

    async def no_sleep(delay):
        delays.append(delay)

    monkeypatch.setattr("backend.agent.context.asyncio.sleep", no_sleep)
    model = Model()
    builder = ContextBuilder(llm=model, conversation_id="source-thread")
    turn = LLMTurnContext()
    builder.bind_llm_turn_context(turn)
    original = [LLMMessage(role="user", content="Actual history")]
    assert asyncio.run(builder._summarize_early(original)) == "\nActual final summary\n"
    assert delays == [1] and model.closed == 2
    assert len({metadata["run_id"] for metadata in model.calls}) == 1
    assert original[0].content == "Actual history"
    assert turn.usage.input_tokens == 42 and turn.usage.output_tokens == 7
    [record] = turn.side_call_records
    assert record["status"] == "success" and record["retry_count"] == 1


def test_context_overflow_can_remove_the_last_history_item_and_retry_the_compact_input_alone():
    class Model:
        def __init__(self):
            self.requests = []

        async def stream_chat(self, messages, tools=None, metadata=None):
            assert tools == []
            self.requests.append((deepcopy(messages), deepcopy(metadata)))
            if any(message.content == "History exceeds the context window" for message in messages):
                yield StreamEvent(type=StreamEventType.ERROR, content="Context window exceeded",
                    raw={"provider_error_code": "context_length_exceeded"})
            else:
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Recovered after trimming the final history item.")
                yield StreamEvent(type=StreamEventType.DONE)

    model = Model()
    builder = ContextBuilder(llm=model, base_instructions="Source base")
    history = [LLMMessage(role="user", content="History exceeds the context window")]
    assert asyncio.run(builder._summarize_early(history)) == "Recovered after trimming the final history item."
    assert len(model.requests) == 2
    assert model.requests[1][0] == [LLMMessage(role="system", content="Source base"),
        LLMMessage(role="user", content=CODEX_SUMMARIZATION_PROMPT)]
    assert model.requests[0][1]["run_id"] == model.requests[1][1]["run_id"]
    assert history[0].content == "History exceeds the context window"
