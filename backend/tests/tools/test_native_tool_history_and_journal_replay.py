"""Unaccepted native tool tails must not survive into provider continuation."""
import asyncio
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import ExecutionJournal
from backend.agent.provider_stream_settlement import ProviderStreamResult
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.agent.streaming_tool_execution import StreamingToolExecution
from backend.agent.tool_stream_tracker import StreamingToolTracker
from backend.config import LLMSettings
from backend.llm.base import LLMMessage, ToolCallEvent, UsageInfo
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.anthropic_adapter import AnthropicAdapter


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["responses", "custom", "anthropic"])
@pytest.mark.parametrize("accept_tail,action", [(False, "proceed"), (False, "terminate"), (True, "proceed")])
async def test_committed_native_history_and_journal_pair_on_next_wire(tmp_path, provider, accept_tail, action):
    calls = [ToolCallEvent(id=key, name="read_file", arguments={"path": key}) for key in ("A", "B")]
    committed = calls if accept_tail else calls[:1]
    if provider == "anthropic":
        reasoning = {"type": "thinking", "thinking": "reason", "signature": "opaque-signature"}
        hosted = {"type": "server_tool_use", "id": "hosted", "name": "web_search", "input": {"query": "reference"}}
        hosted_result = {"type": "web_search_tool_result", "tool_use_id": "hosted", "content": []}
        items = [{"type": "anthropic_message", "content": [reasoning, hosted, hosted_result, *[
            {"type": "tool_use", "id": call.id, "name": call.name, "input": call.arguments} for call in calls
        ]]}]
    else:
        reasoning = {"type": "reasoning", "id": "reason", "summary": [], "encrypted_content": "opaque-reasoning"}
        hosted = {"type": "web_search_call", "id": "hosted", "status": "completed"}
        items = [reasoning, hosted, *[
            {"type": "custom_tool_call" if provider == "custom" else "function_call", "id": f"item-{call.id}",
             "call_id": call.id, "name": call.name, "input" if provider == "custom" else "arguments": '{"path":"' + call.id + '"}',
             **({"status": "completed" if call.id == "A" or accept_tail else "incomplete"} if provider == "responses" else {})}
            for call in calls
        ]]
    context = ContextBuilder()
    history = context.append_assistant_tool_calls(committed)
    for call in committed:
        context._history_store.append(LLMMessage(role="tool", content=f"result {call.id}", tool_call_id=call.id, name=call.name))
    journal = ExecutionJournal("native-tail", base_dir=tmp_path)
    owner = SimpleNamespace(context_builder=context,
        tool_context=SimpleNamespace(run_context=SimpleNamespace(execution_journal=journal)),
        settings=SimpleNamespace(max_tool_calls=0), agent_state=SimpleNamespace(tool_calls=[]),
        turn_start_tool_call_count=0)
    executor = StreamingToolExecution(owner, "iteration")
    # StreamingToolExecution.submit distinguishes client-side tool searches
    # from ordinary calls, while the stream tracks only the provider IDs.
    executor.calls = {(call.id, call.native_type == "tool_search_call"): call for call in committed}
    executor.history_message = history
    state = StreamAttemptState(
        tool_calls=calls, response_items=items,
        committed_tool_ids={call.id for call in committed}, provider_done=True,
    )

    async def provider_events():
        yield ProviderStreamResult(action, state, StreamTextState(), StreamingToolTracker(), UsageInfo(), UsageInfo(), "max_output_tokens" if not accept_tail else "tool_calls", "commentary", 0)

    async for _ in executor.project(provider_events()):
        pass
    saved_message = journal.read_events()[-1].payload["message"]
    assert saved_message["provider_items"] == history.provider_items
    kept = history.provider_items[0]["content"] if provider == "anthropic" else history.provider_items
    assert reasoning in kept
    assert hosted in kept
    native_ids = [
        item["id" if item["type"] == "tool_use" else "call_id"]
        for item in kept if item["type"] in {"tool_use", "function_call", "custom_tool_call"}
    ]
    assert native_ids == [call.id for call in committed]
    if provider == "anthropic":
        assert hosted_result in kept
        adapter = object.__new__(AnthropicAdapter)
        _, wire = adapter._convert_messages(context._get_history_within_budget())
        blocks = [block for message in wire if isinstance(message["content"], list) for block in message["content"]]
        call_ids = [item["id"] for item in blocks if item.get("type") == "tool_use"]
        result_ids = [item["tool_use_id"] for item in blocks if item.get("type") == "tool_result"]
        assert reasoning in blocks and hosted in blocks and hosted_result in blocks
    else:
        adapter = OpenAIAdapter(LLMSettings(api_key="", provider="openai", wire_api="responses", supports_custom_tools=provider == "custom"))
        try:
            wire = adapter._build_responses_input(context._get_history_within_budget())
        finally:
            await adapter.aclose()
        call_ids = [item["call_id"] for item in wire if item.get("type") in {"function_call", "custom_tool_call"}]
        result_ids = [item["call_id"] for item in wire if item.get("type") in {"function_call_output", "custom_tool_call_output"}]
        assert reasoning in wire
    assert call_ids == result_ids == [call.id for call in committed]
