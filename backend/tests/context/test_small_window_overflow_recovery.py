"""A model whose real window is smaller than the configured budget stays usable.

The configured default window is large, so for such models reactive compaction
after the provider's overflow error is the recovery path. It must recognise the
provider's wording and must be available again after the provider accepts a
compacted prompt, within the same user turn.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest

from backend.agent.context import ContextBuilder
from backend.agent.error_withholding import is_context_overflow_error
from backend.agent.loop import run_agent_loop
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, PermissionSettings, TokenBudget
from backend.llm.base import LLMAdapter, LLMMessage, StreamEvent, StreamEventType, ToolCallEvent, estimate_llm_context_tokens
from backend.llm.errors import classify_llm_error, sanitize_llm_error_message
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.tools.base import BaseTool, ToolResult, ToolSchema
from backend.tools.registry import ToolRegistry

REAL_WINDOW = 45_000


@pytest.mark.parametrize(
    "message",
    [
        "Range of input length should be [1, 30720]",
        "This model's maximum prompt length is 131072 but the request contains 537812 tokens",
        "Your request exceeded model token limit: 262144 (requested: 300000)",
        "the request exceeds the available context size, try increasing it",
        "tokens to keep from the initial prompt is greater than the context length",
        "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)",
        "The input (140000 tokens) is longer than the model's context length (131072 tokens).",
        "prompt too long; exceeded max context length by 812 tokens",
    ],
)
def test_provider_overflow_wordings_enter_reactive_compaction(message: str) -> None:
    assert classify_llm_error(message).error_type == "prompt_too_long"
    assert is_context_overflow_error(message)
    assert "/compact" in sanitize_llm_error_message(message)


@pytest.mark.parametrize(
    "message",
    [
        "ThrottlingException: Too many tokens, please wait before trying again.",
        "Rate limit reached for gpt-x in organization org-1 on tokens per min (TPM)",
    ],
)
def test_throttling_that_mentions_tokens_is_not_an_overflow(message: str) -> None:
    assert classify_llm_error(message).error_type != "prompt_too_long"


@pytest.mark.parametrize(
    "provider_error_type,diagnostic,request_lengths",
    [
        ("prompt_too_long", "Request rejected", [3, 2]),
        ("auth", "Prompt too long", [3]),
    ],
)
def test_compaction_uses_the_provider_error_type_and_stops_at_the_prompt(
    provider_error_type: str, diagnostic: str, request_lengths: list[int],
) -> None:
    requests = []

    class RejectingModel:
        async def stream_chat(self, messages, tools=None, metadata=None):
            requests.append(messages)
            yield StreamEvent(type=StreamEventType.ERROR, content=diagnostic,
                raw={"provider_error_type": provider_error_type})

    builder = ContextBuilder(llm=RejectingModel(), base_instructions="Source base")
    builder.append_user("Keep my original request.")
    before = builder.export_snapshot()
    with pytest.raises(RuntimeError, match=diagnostic):
        asyncio.run(builder.compact())
    assert [len(messages) for messages in requests] == request_lengths
    assert builder.export_snapshot()["history"] == before["history"]
    assert builder.export_snapshot()["compaction_count"] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("old_calls", [("TRIM_OLD_TOOL",), ("TRIM_OLD_TOOL", "sibling")])
async def test_compaction_retries_without_orphaned_tool_results(tmp_path: Path, old_calls: tuple[str, ...]) -> None:
    from backend.tests.compaction.test_local_compaction_agent_inputs_chain import chat_receiver

    async with chat_receiver(tmp_path / "wire", overflow_marker="TRIM_OLD_TOOL",
            response_text="Reviewed the files.") as (adapter, requests, errors):
        builder = ContextBuilder(llm=adapter, base_instructions="Source base")
        for batch in (old_calls, ("recent",)):
            builder.append_assistant_tool_calls([
                ToolCallEvent(id=call_id, name="big_read", arguments={"file": call_id}) for call_id in batch])
            for call_id in reversed(batch):
                builder.append_tool_result(call_id, "big_read", ToolResult(content=f"Read {call_id}."))
        builder.append_user("Keep this constraint.")
        active = builder.append_assistant_tool_calls([ToolCallEvent(id="inflight", name="big_read", arguments={})])

        assert await builder.compact() == "Reviewed the files."
        assert not errors and len(requests) == 2
        assert "TRIM_OLD_TOOL" in json.dumps(requests[0])
        retry = requests[1]["messages"]
        assert "TRIM_OLD_TOOL" not in json.dumps(retry)
        assert [item["tool_call_id"] for item in retry if item["role"] == "tool"] == ["recent"]
        assert [call["id"] for item in retry for call in item.get("tool_calls", [])] == ["recent"]
        assert retry[-2]["content"] == "Keep this constraint."
        assert "inflight" not in json.dumps(requests)
        assert builder._history[-1] is active


@pytest.mark.asyncio
@pytest.mark.parametrize("order", ["call_first", "output_first", "unmatched_output"])
async def test_overflow_removes_only_matching_history_items(order: str) -> None:
    class Model:
        async def stream_chat(self, messages, tools=None, metadata=None):
            if any(item.content == "Old output" for item in messages):
                raise _qwen_overflow(REAL_WINDOW + 1)
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Recovered.")
            yield StreamEvent(type=StreamEventType.DONE)

    call = LLMMessage(role="assistant", tool_calls=[ToolCallEvent(id="old", name="big_read", arguments={})])
    output = LLMMessage(role="tool", tool_call_id="old", content="Old output")
    standalone = LLMMessage(role="tool", name="context", client_authored=True, content="Independent context")
    history = [call, standalone, output] if order == "call_first" else [output, standalone]
    if order == "output_first":
        history.append(call)
    history.append(LLMMessage(role="user", content="Keep this request."))
    accepted = []
    builder = ContextBuilder(llm=Model(), base_instructions="Source base")
    assert await builder._summarize_early(history, summarized_input=accepted) == "Recovered."
    assert accepted == [standalone, history[-1]]
    assert output in history


@pytest.mark.asyncio
async def test_cancelled_overflow_retry_preserves_the_original_tool_history() -> None:
    requests = []

    class Model:
        async def stream_chat(self, messages, tools=None, metadata=None):
            requests.append(messages)
            if len(requests) == 1:
                raise _qwen_overflow(REAL_WINDOW + 1)
            if len(requests) == 2:
                raise asyncio.CancelledError
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Recovered.")
            yield StreamEvent(type=StreamEventType.DONE)

    builder = ContextBuilder(llm=Model(), base_instructions="Source base")
    builder.append_assistant_tool_calls([ToolCallEvent(id="old", name="big_read", arguments={})])
    builder.append_tool_result("old", "big_read", ToolResult(content="Original output"))
    builder.append_code_mode_notification(tool_call_id="old", cell_id="cell", text="Independent notice")
    before = builder.export_snapshot()
    with pytest.raises(asyncio.CancelledError):
        await builder.compact()
    assert builder.export_snapshot()["history"] == before["history"]
    assert builder.export_snapshot()["compaction_count"] == 0
    assert [item.content for item in requests[1][1:-1]] == ["Independent notice"]
    assert await builder.compact() == "Recovered."
    assert requests[2] == requests[0]


def _qwen_overflow(tokens: int) -> httpx.HTTPStatusError:
    body = {"error": {"message": f"Range of input length should be [1, {REAL_WINDOW}]", "type": "invalid_request_error"}}
    request = httpx.Request("POST", "https://dashscope.invalid/compatible-mode/v1/chat/completions")
    response = httpx.Response(400, request=request, content=json.dumps(body).encode())
    return httpx.HTTPStatusError(f"Client error '400 Bad Request' ({tokens} tokens)", request=request, response=response)


class _SmallWindowLLM(LLMAdapter):
    def __init__(self, tool_rounds: int) -> None:
        self.tool_rounds = tool_rounds
        self.rounds_done = 0
        self.overflows = 0
        self.compactions = 0

    async def stream_chat(self, messages, tools=None, metadata=None):
        tokens = estimate_llm_context_tokens(messages, tools)
        if tokens > REAL_WINDOW:
            self.overflows += 1
            raise _qwen_overflow(tokens)
        if (metadata or {}).get("query_source") == "compact":
            self.compactions += 1
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK,
                content="## Goal\nReview files.\n## Progress\nReviewed the earlier files.")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")
            return
        if self.rounds_done < self.tool_rounds:
            self.rounds_done += 1
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent(
                id=f"call_{self.rounds_done}", name="big_read", arguments={"n": self.rounds_done})])
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls")
            return
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="All files reviewed.")
        yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")

    async def simple_chat(self, messages, *, max_tokens=None):
        raise AssertionError("Native compaction must use the normal model stream")


class _BigReadTool(BaseTool):
    name = "big_read"
    description = "Read one large file."
    read_only = True

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={"type": "object", "properties": {"n": {"type": "integer"}}},
        )

    async def execute(self, args, context=None):
        return ToolResult(content=(f"file {args.get('n')} line\n" * 2_000)[:30_000], status="success")


def test_long_turn_recovers_from_every_overflow(tmp_path: Path) -> None:
    # Source history caps each undeclared output at 10,000 bytes. Accumulate
    # enough real outputs to cross this provider's smaller window repeatedly.
    llm = _SmallWindowLLM(tool_rounds=36)
    registry = ToolRegistry()
    registry.register(_BigReadTool())

    async def run() -> list:
        events = []
        async for event in run_agent_loop(
            user_message="Review every file in the repo.",
            llm=llm,
            tool_registry=registry,
            artifact_store=ArtifactStore(storage_dir=str(tmp_path / "artifacts")),
            permission_checker=PermissionChecker(settings=PermissionSettings(), workspace_root=tmp_path),
            agent_settings=AgentSettings(max_iterations=60),
            token_budget=TokenBudget(total=1_000_000),
            permission_context=PermissionContext(mode="bypass"),
        ):
            events.append(event)
        return events

    events = asyncio.run(run())
    done = [event for event in events if event.type == "done"][-1]
    assert llm.overflows >= 2
    assert llm.compactions >= 2
    assert done.data.get("status") == "completed", done.data
    assert llm.rounds_done == 36
