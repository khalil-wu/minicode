from __future__ import annotations

import asyncio
import json
from copy import deepcopy

import pytest

from backend.agent.context import ContextBuilder
from backend.config import LLMSettings
from backend.llm.base import (
    LLMMessage,
    LLMTurnContext,
    StreamEvent,
    StreamEventType,
    UsageInfo,
)
from backend.llm.openai_adapter import OpenAIAdapter
from backend.tests.compaction.test_manual_compaction_model_lifetime import CompactEndpoint


@pytest.mark.parametrize("manual,reason,phase", [
    (True, "context_limit", None),
    (False, "context_limit", "pre_turn"),
    (False, "context_limit", "mid_turn"),
    (False, "context_limit", "post_turn"),
    (False, "model_downshift", "pre_turn"),
    (False, "comp_hash_changed", "pre_turn"),
])
def test_real_local_http_compaction_carries_source_dispatch_facts(manual, reason, phase):
    async def scenario(endpoint):
        adapter = OpenAIAdapter(LLMSettings(api_key="fixture", provider="openai", base_url=endpoint.url,
            model="gpt-5.1", wire_api="responses", responses_websocket=False, native_compaction=False))
        builder = ContextBuilder(llm=adapter, conversation_id="source-thread", base_instructions="Source base")
        builder.append_user("Preserve the original request.")
        builder.append_assistant("Settled work.")
        source = {"window_id": "window-before", "root_turn_id": "root-turn",
            "request_kind": "turn", "compaction": {"trigger": "untrusted"},
            "tool_namespaces_info": {"old-finalized-inventory": {}}}
        metadata = {"session_id": "source-session", "thread_id": "source-thread",
            "turn_id": "issuing-turn", "run_id": "issuing-turn", "_source_responses_metadata": source}
        before = deepcopy(metadata)
        try:
            await builder.compact(manual=manual, reason=reason, phase=phase, request_metadata=metadata)
            [(path, request)] = endpoint.requests
            expected = {"trigger": "manual" if manual else "auto",
                "reason": "user_requested" if manual else reason, "implementation": "responses",
                "phase": phase or "standalone_turn", "strategy": "memento"}
            client = request["client_metadata"]
            assert path == "/v1/responses" and request["tools"] == []
            assert client["turn_id"] == "issuing-turn"
            canonical = json.loads(client["x-codex-turn-metadata"])
            assert canonical["request_kind"] == "compaction"
            assert canonical["compaction"] == expected and canonical["window_id"] == "window-before"
            assert "request_kind" not in client and "compaction" not in client and "window_id" not in client
            assert client["x-codex-window-id"] == "window-before"
            assert canonical["root_turn_id"] == "root-turn"
            assert "tool_namespaces_info" not in canonical
            assert not any(key in expected for key in ("status", "error", "duration"))
            assert metadata == before
        finally:
            await adapter.aclose()
    with CompactEndpoint() as endpoint:
        asyncio.run(scenario(endpoint))


def test_overflow_and_transient_retries_share_one_accounting_owner_and_reset_the_budget(monkeypatch):
    class Model:
        _stream_max_retries = 1

        def __init__(self):
            self.requests = []
            self.closed = 0

        async def stream_chat(self, messages, tools=None, metadata=None):
            assert tools == []
            self.requests.append((deepcopy(messages), deepcopy(metadata)))
            try:
                attempt = len(self.requests)
                if attempt in (1, 3):
                    yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Abandoned attempt.")
                    yield StreamEvent(type=StreamEventType.ERROR, content="503 service unavailable",
                        usage=UsageInfo(input_tokens=10, output_tokens=1))
                elif attempt == 2:
                    yield StreamEvent(type=StreamEventType.ERROR, content="Context window exceeded",
                        raw={"provider_error_code": "context_length_exceeded"},
                        usage=UsageInfo(input_tokens=20, output_tokens=2))
                else:
                    yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="\nCompleted summary.\n")
                    yield StreamEvent(type=StreamEventType.DONE, usage=UsageInfo(input_tokens=30, output_tokens=3))
            finally:
                self.closed += 1
    delays = []
    async def no_sleep(delay):
        delays.append(delay)
    monkeypatch.setattr("backend.agent.context.asyncio.sleep", no_sleep)
    model, turn = Model(), LLMTurnContext()
    builder = ContextBuilder(llm=model, base_instructions="Source base", conversation_id="source-thread")
    builder.bind_llm_turn_context(turn)
    history = [LLMMessage(role="user", content="Overflowing history.")]
    assert asyncio.run(builder._summarize_early(history, request_metadata={"turn_id": "issuing-turn"})) == "\nCompleted summary.\n"
    assert model.closed == len(model.requests) == 4 and len(delays) == 2
    assert len({metadata["run_id"] for _, metadata in model.requests}) == 1
    assert {metadata["turn_id"] for _, metadata in model.requests} == {"issuing-turn"}
    assert len(model.requests[1][0]) == 3 and len(model.requests[2][0]) == 2
    [record] = turn.side_call_records
    assert record["status"] == "success" and record["retry_count"] == 2
    assert len(record["requests"]) == 4
    assert (turn.usage.input_tokens, turn.usage.output_tokens) == (70, 7)
    assert (record["usage"]["input_tokens"], record["usage"]["output_tokens"]) == (70, 7)
    assert "error_type" not in record and history[0].content == "Overflowing history."


def test_source_metadata_keeps_inventory_in_body_and_compatibility_headers_bounded():
    from backend.llm.openai_adapter import (
        _responses_client_metadata,
        _responses_identity_headers,
    )
    source = {
        "installation_id": "installation", "session_id": "session", "thread_id": "thread",
        "turn_id": "turn", "window_id": "window", "parent_thread_id": "parent",
        "parent_turn_id": "parent-turn", "root_turn_id": "root-turn", "request_kind": "turn",
        "tool_namespaces_info": {"large": {"functions": {str(i): {"name": "tool" + str(i)} for i in range(400)}}},
        "agent_name": "root", "product_extra": "inside-canonical-only",
    }
    original = deepcopy(source)
    client = _responses_client_metadata({"session_id": "old", "thread_id": "old",
        "x-openai-subagent": "collab_spawn", "_source_responses_metadata": source})
    assert set(client) == {"x-codex-installation-id", "session_id", "thread_id", "turn_id",
        "x-codex-window-id", "x-codex-parent-thread-id", "parent_turn_id", "root_turn_id",
        "x-openai-subagent", "x-codex-turn-metadata"}
    assert client["session_id"] == "session" and client["x-codex-window-id"] == "window"
    canonical = json.loads(client["x-codex-turn-metadata"])
    assert canonical == original
    headers = _responses_identity_headers(client)
    header = json.loads(headers["x-codex-turn-metadata"])
    assert "tool_namespaces_info" not in header and header["product_extra"] == "inside-canonical-only"
    assert len(headers["x-codex-turn-metadata"]) < len(client["x-codex-turn-metadata"])
    assert source == original


