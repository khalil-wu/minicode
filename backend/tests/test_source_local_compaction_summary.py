"""compact.rs selects completed assistant OutputText with plan_mode=false."""
from __future__ import annotations

from contextlib import asynccontextmanager
from copy import deepcopy
import json

import pytest

from backend.agent.codex_prompts import CODEX_SUMMARIZATION_PROMPT
from backend.agent.context import COMPACTION_SUMMARY_PREFIX, ContextBuilder
from backend.config import LLMSettings
from backend.llm.base import LLMTurnContext, capture_response_items
from backend.llm.openai_adapter import OpenAIAdapter
from backend.memory.citations import strip_citations


def message(item_id, text, *, role="assistant", phase="commentary"):
    return {"type": "message", "id": item_id, "status": "completed", "role": role,
        "phase": phase, "content": [{"type": "output_text", "text": text, "annotations": []}]}


@asynccontextmanager
async def responses_receiver(root, events, *, terminal_output=None, initial_error=None, hold=None):
    """Serve actual Responses SSE and retain its wire input/output for inspection."""
    import asyncio

    root.mkdir(parents=True)
    requests, errors, writers = [], [], set()
    if terminal_output is None:
        terminal_output = [event["item"] for event in events if event["type"] == "response.output_item.done"]
    response = {"id": "compact-source-response", "status": "completed", "output": terminal_output,
        "usage": {"input_tokens": 100, "output_tokens": 20}}
    frames = [*deepcopy(events), {"type": "response.completed", "response": response}]
    payload = "".join("data: " + json.dumps(event, ensure_ascii=False) + "\n\n" for event in frames).encode()
    (root / "response.sse").write_bytes(payload)

    async def receive(reader, writer):
        writers.add(writer)
        try:
            headers = await reader.readuntil(b"\r\n\r\n")
            length = next(int(line.split(b":", 1)[1]) for line in headers.split(b"\r\n")
                if line.lower().startswith(b"content-length:"))
            raw = await reader.readexactly(length)
            index = len(requests)
            (root / f"request-{index}.headers").write_bytes(headers)
            (root / f"request-{index}.json").write_bytes(raw)
            requests.append(json.loads(raw))
            assert headers.startswith(b"POST /v1/responses ")
            current_payload = payload
            if index == 0 and initial_error is not None:
                current_payload = ("data: " + json.dumps(initial_error) + "\n\n").encode()
            (root / f"response-{index}.sse").write_bytes(current_payload)
            if hold is not None:
                await hold.wait()
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: "
                + str(len(current_payload)).encode() + b"\r\n\r\n" + current_payload)
            await writer.drain()
        except Exception as exc:
            errors.append(repr(exc))
        finally:
            writer.close()
            await writer.wait_closed()
            writers.discard(writer)

    server = await asyncio.start_server(receive, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    adapter = OpenAIAdapter(LLMSettings(provider="openai", api_key="source-fixture", model="gpt-5.1",
        base_url=f"http://127.0.0.1:{port}/v1", wire_api="responses", native_compaction=False,
        responses_websocket=False))
    try:
        yield adapter, requests, errors
    finally:
        if hold is not None:
            hold.set()
        await adapter.aclose()
        server.close()
        await server.wait_closed()
        for writer in list(writers):
            writer.close()
            await writer.wait_closed()


@pytest.mark.parametrize("text,visible,bodies", [
    ("a<oai-mem-citation>one</oai-mem-citation>b<oai-mem-citation>two</oai-mem-citation>c", "abc", ["one", "two"]),
    ("x<oai-mem-citation>y", "x", ["y"]),
    ("hello <oai-mem-", "hello <oai-mem-", []),
    ("a<oai-mem-citation>x<oai-mem-citation>y</oai-mem-citation>z</oai-mem-citation>b",
        "az</oai-mem-citation>b", ["x<oai-mem-citation>y"]),
    ("前<oai-mem-citation>二</oai-mem-citation>後", "前後", ["二"]),
    ("<oai-mem-citation></oai-mem-citation>", "", [""]),
    ("<oai-mem-citation>x</oai-mem-", "", ["x</oai-mem-"]),
    ("<OAI-MEM-CITATION>x</OAI-MEM-CITATION>", "<OAI-MEM-CITATION>x</OAI-MEM-CITATION>", []),
    ("<oai-mem-citation attr='x'>y</oai-mem-citation>", "<oai-mem-citation attr='x'>y</oai-mem-citation>", []),
])
def test_literal_citation_boundaries_match_the_source_parser(text, visible, bodies):
    assert strip_citations(text) == (visible, bodies)


@pytest.mark.asyncio
async def test_real_completed_items_own_order_role_content_and_visible_summary(tmp_path):
    first = message("earlier-final", "Earlier final answer", phase="final_answer")
    selected = message("later-commentary", "")
    selected["content"] = [
        {"type": "output_text", "text": " \nα<oai-mem-", "annotations": []},
        {"type": "input_text", "text": "Input text is not assistant OutputText"},
        {"type": "refusal", "refusal": "Refusal is not summary text"},
        {"type": "output_text", "text": "citation>hidden</oai-mem-citation>β<proposed_plan>retain</proposed_plan>\n ",
            "annotations": []},
    ]
    citation_only = message("citation-only", " \n<oai-mem-citation>hidden at EOF")
    refusal = message("refusal-only", "")
    refusal["content"] = [{"type": "refusal", "refusal": "Private refusal receipt"}]
    user = message("not-assistant", "User text cannot be the summary", role="user")
    tool = {"type": "function_call", "id": "tool-output", "call_id": "never-execute",
        "name": "source-unoffered-tool", "arguments": "{}"}
    items = [first, selected, citation_only, refusal, user, tool]
    events = [
        {"type": "response.output_text.delta", "item_id": "later-commentary", "delta": "Wrong delta order"},
        {"type": "response.reasoning_text.delta", "item_id": "reasoning", "delta": "Private reasoning"},
        {"type": "response.output_item.added", "output_index": 5, "item": tool},
        *[{"type": "response.output_item.done", "output_index": index, "item": item}
            for index, item in enumerate(items)],
    ]
    expected = " \nαβ<proposed_plan>retain</proposed_plan>\n "
    async with responses_receiver(tmp_path / "wire", events, terminal_output=list(reversed(items))) as (adapter, requests, errors):
        builder = ContextBuilder(llm=adapter, base_instructions="Source base", conversation_id="source-summary")
        builder.append_user("Keep original constraints.")
        turn = LLMTurnContext()
        builder.bind_llm_turn_context(turn)
        assert await builder.compact(phase="post_turn") == expected
        assert not errors and len(requests) == 1
        assert requests[0]["tools"] == [] and requests[0]["stream"] is True
        assert requests[0]["input"][-1]["content"][0]["text"] == CODEX_SUMMARIZATION_PROMPT
        assert builder._history[-1].content == COMPACTION_SUMMARY_PREFIX + expected
        assert (turn.usage.input_tokens, turn.usage.output_tokens) == (100, 20)
        assert turn.side_call_records[0]["status"] == "success"
        assert capture_response_items.get() is False
        snapshot_path = tmp_path / "after.json"
        snapshot_path.write_text(json.dumps(builder.export_snapshot(), ensure_ascii=False))
        cold = ContextBuilder(llm=adapter, base_instructions="Source base")
        cold.load_snapshot(json.loads(snapshot_path.read_text()))
        assert cold._history[-1].content == COMPACTION_SUMMARY_PREFIX + expected


@pytest.mark.asyncio
async def test_prompt_overflow_trimming_preserves_the_canonical_history_fallback(tmp_path):
    terminal = message("terminal-only", "An uncommitted terminal snapshot")
    error = {"type": "response.failed", "response": {"id": "too-long", "status": "failed",
        "error": {"code": "context_length_exceeded", "message": "Context window exceeded"}}}
    async with responses_receiver(tmp_path / "wire", [], terminal_output=[terminal], initial_error=error) as (adapter, requests, errors):
        builder = ContextBuilder(llm=adapter, base_instructions="Source base")
        builder.append_assistant(" \nOriginal assistant before the trimmed prompt.\n ")
        builder.append_user("Current user constraints.")
        assert await builder.compact(phase="mid_turn") == " \nOriginal assistant before the trimmed prompt.\n "
        assert len(requests) == 2 and not errors
        assert all("instructions" not in request for request in requests)
        assert requests[0]["input"][0] == requests[1]["input"][0]
        assert requests[0]["input"][0]["role"] == "developer"
        assert requests[0]["input"][0]["content"] == [{"type": "input_text", "text": "Source base"}]
        assert requests[0]["input"][1]["role"] == "assistant"
        assert all(item.get("role") != "assistant" for item in requests[1]["input"])
        assert capture_response_items.get() is False


@pytest.mark.asyncio
async def test_capture_restores_the_calling_context_after_success_and_cancellation(tmp_path):
    import asyncio

    item = message("completed", "Actual completed assistant")
    events = [{"type": "response.output_item.done", "output_index": 0, "item": item}]
    async with responses_receiver(tmp_path / "success", events) as (adapter, requests, errors):
        builder = ContextBuilder(llm=adapter)
        builder.append_user("Current request")
        token = capture_response_items.set(True)
        try:
            assert await builder.compact(phase="post_turn") == "Actual completed assistant"
            assert capture_response_items.get() is True
        finally:
            capture_response_items.reset(token)
        assert len(requests) == 1 and not errors

    hold = asyncio.Event()
    async with responses_receiver(tmp_path / "cancelled", events, hold=hold) as (adapter, requests, errors):
        builder = ContextBuilder(llm=adapter)
        builder.append_user("Keep the current request")
        before = builder.export_snapshot()["history"]
        turn = LLMTurnContext()
        builder.bind_llm_turn_context(turn)

        async def compact():
            try:
                await builder.compact(phase="post_turn")
            except asyncio.CancelledError:
                assert capture_response_items.get() is False
                raise

        operation = asyncio.create_task(compact())
        try:
            async with asyncio.timeout(5):
                while not requests:
                    await asyncio.sleep(0)
            operation.cancel()
            with pytest.raises(asyncio.CancelledError):
                await operation
            assert builder.export_snapshot()["history"] == before
            assert turn.side_call_records[0]["status"] == "cancelled"
        finally:
            hold.set()


@pytest.mark.asyncio
async def test_hidden_markup_is_stripped_once_after_output_text_is_joined(tmp_path):
    raw = "x<oai-mem-<oai-mem-citation>hidden</oai-mem-citation>citation>unclosed"
    item = message("stitched-opener", raw)
    events = [{"type": "response.output_item.done", "output_index": 0, "item": item}]
    async with responses_receiver(tmp_path / "wire", events) as (adapter, requests, errors):
        builder = ContextBuilder(llm=adapter)
        builder.append_user("Current request")
        assert await builder.compact(phase="post_turn") == "x<oai-mem-citation>unclosed"
        assert len(requests) == 1 and not errors


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["standalone_turn", "pre_turn", "mid_turn", "post_turn"])
@pytest.mark.parametrize("boundary", ["completed_only", "citation_only", "refusal_only"])
async def test_empty_completed_output_uses_source_phase_and_cold_history(tmp_path, phase, boundary):
    expected = " \nExisting <proposed_plan>keep</proposed_plan> work.\n "
    stored = message("stored-assistant", " \nExisting <oai-mem-citation>memory</oai-mem-citation><proposed_plan>keep</proposed_plan> work.\n ")
    starter = ContextBuilder(base_instructions="Source base")
    starter.append_user("Preserve original user constraints.")
    starter.append_assistant("A display projection cannot replace typed history", provider_items=[stored])
    starter.append_assistant("Another divergent projection", provider_items=[
        message("stored-citation-only", "<oai-mem-citation>hidden")])
    before_path = tmp_path / "before.json"
    before_path.write_text(json.dumps(starter.export_snapshot(), ensure_ascii=False))
    terminal = message("terminal-only", "The terminal snapshot must not create an OutputItemDone")
    if boundary == "completed_only":
        events = [{"type": "response.output_text.delta", "item_id": terminal["id"], "delta": "Uncommitted delta"}]
    elif boundary == "citation_only":
        terminal = message("citation-only", " \n<oai-mem-citation>hidden")
        events = [{"type": "response.output_item.done", "output_index": 0, "item": terminal}]
    else:
        terminal = message("refusal-only", "")
        terminal["content"] = [{"type": "refusal", "refusal": "Refusal is not OutputText"}]
        events = [{"type": "response.output_item.done", "output_index": 0, "item": terminal}]
    async with responses_receiver(tmp_path / "wire", events, terminal_output=[terminal]) as (adapter, requests, errors):
        cold = ContextBuilder(llm=adapter, base_instructions="Source base")
        cold.load_snapshot(json.loads(before_path.read_text()))
        before = cold.export_snapshot()
        turn = LLMTurnContext()
        cold.bind_llm_turn_context(turn)
        if phase == "post_turn":
            with pytest.raises(RuntimeError, match="^Post-turn compaction completed without an assistant summary$"):
                await cold.compact(phase=phase)
            assert cold.export_snapshot()["history"] == before["history"]
            assert turn.side_call_records[0]["status"] == "failed"
        else:
            assert await cold.compact(phase=phase) == expected
            assert cold._history[-1].content == COMPACTION_SUMMARY_PREFIX + expected
            assert turn.side_call_records[0]["status"] == "success"
        assert len(requests) == 1 and not errors
        assert (turn.usage.input_tokens, turn.usage.output_tokens) == (100, 20)
        assert capture_response_items.get() is False
