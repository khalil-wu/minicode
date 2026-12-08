"""Tests for provider-native raw stream_event passthrough (citations, usage, finish_reason).

Verifies that:
1. _extract_url_citations extracts url_citation annotations from DONE events
2. The raw dict with citations flows through StreamEvent.DONE
"""

from __future__ import annotations

import asyncio
import hashlib
from types import SimpleNamespace

from backend.config import LLMSettings
from backend.llm.base import StreamEvent, StreamEventType, UsageInfo
from backend.llm.base import LLMMessage
from backend.llm.openai_adapter import _extract_url_citations
from backend.llm.openai_adapter import _extract_response_output_items
from backend.llm.openai_adapter import _safe_request_summary
from backend.llm.openai_adapter import OpenAIAdapter


def _annotation(url: str, title: str, start: int = 0, end: int = 10) -> SimpleNamespace:
    return SimpleNamespace(
        type="url_citation",
        url=url,
        title=title,
        start_index=start,
        end_index=end,
    )


async def _collect(stream):
    return [event async for event in stream]


def test_extract_url_citations_from_annotations():
    event = SimpleNamespace(
        annotations=[
            _annotation("https://example.com/a", "Source A", 0, 5),
            _annotation("https://example.com/b", "Source B", 6, 10),
        ]
    )
    citations = _extract_url_citations(event)
    assert len(citations) == 2
    assert citations[0]["url"] == "https://example.com/a"
    assert citations[0]["title"] == "Source A"
    assert citations[0]["range"] == [0, 5]
    assert citations[1]["url"] == "https://example.com/b"


def test_extract_url_citations_skips_non_url_annotations():
    event = SimpleNamespace(
        annotations=[
            SimpleNamespace(type="other_annotation", url="https://ignored.example", title="Ignored"),
            _annotation("https://example.com/real", "Real Source"),
        ]
    )
    citations = _extract_url_citations(event)
    assert len(citations) == 1
    assert citations[0]["url"] == "https://example.com/real"


def test_extract_url_citations_empty():
    assert _extract_url_citations(SimpleNamespace(annotations=None)) == []
    assert _extract_url_citations(SimpleNamespace(annotations=[])) == []


def test_extract_url_citations_skips_empty_urls():
    event = SimpleNamespace(
        annotations=[
            _annotation("", "No URL"),
            _annotation("https://example.com/valid", "Valid"),
        ]
    )
    citations = _extract_url_citations(event)
    assert len(citations) == 1
    assert citations[0]["url"] == "https://example.com/valid"


def test_raw_done_carries_citations_field():
    """The DONE event's raw dict should be able to carry citations."""
    raw_done = {
        "provider": "openai_responses",
        "finish_reason": "stop",
        "citations": [
            {"url": "https://example.com", "title": "Test", "range": [0, 5]},
        ],
    }
    event = StreamEvent(
        type=StreamEventType.DONE,
        usage=UsageInfo(),
        finish_reason="stop",
        raw=raw_done,
    )
    assert event.raw["citations"] is not None
    assert len(event.raw["citations"]) == 1
    assert event.raw["citations"][0]["url"] == "https://example.com"
    assert event.finish_reason == "stop"
    assert event.raw["provider"] == "openai_responses"
    assert event.raw["finish_reason"] == "stop"


def test_raw_done_without_citations():
    """DONE events without citations should have empty or missing citations in raw."""
    raw_done = {"provider": "openai_chat_completions", "finish_reason": "stop"}
    event = StreamEvent(
        type=StreamEventType.DONE,
        usage=UsageInfo(),
        finish_reason="stop",
        raw=raw_done,
    )
    assert "citations" not in event.raw
    assert event.raw["finish_reason"] == "stop"
    assert event.usage.input_tokens == 0
    assert event.usage.output_tokens == 0


def test_raw_usage_metadata_preserved():
    """Usage details from the provider should be in raw_done.usage."""
    raw_done = {
        "provider": "openai_responses",
        "usage": {
            "input_tokens": 100,
            "output_tokens": 50,
            "cached_prompt_tokens": 10,
            "reasoning_output_tokens": 12,
        },
        "finish_reason": "stop",
    }
    event = StreamEvent(
        type=StreamEventType.DONE,
        usage=UsageInfo(
            input_tokens=100,
            output_tokens=50,
            cache_read_input_tokens=10,
            reasoning_output_tokens=12,
        ),
        finish_reason="stop",
        raw=raw_done,
    )
    assert event.raw["usage"]["input_tokens"] == 100
    assert event.raw["usage"]["output_tokens"] == 50
    assert event.usage.input_tokens == 100
    assert event.usage.output_tokens == 50
    assert event.usage.cache_read_input_tokens == 10
    assert event.usage.reasoning_output_tokens == 12
    assert event.finish_reason == "stop"


def test_extract_response_output_items_keeps_safe_structure_only():
    response = SimpleNamespace(
        output=[
            SimpleNamespace(
                type="reasoning",
                id="rs_1",
                summary=[],
                encrypted_content="opaque-secret-reasoning",
            ),
            SimpleNamespace(
                type="message",
                id="msg_1",
                role="assistant",
                phase="commentary",
                content=[SimpleNamespace(type="output_text", text="do not copy me")],
            ),
            SimpleNamespace(
                type="function_call",
                id="fc_1",
                call_id="call_1",
                name="read_file",
                arguments='{"file_path":"README.md"}',
            ),
            SimpleNamespace(
                type="web_search_call",
                id="ws_1",
                status="completed",
                action=SimpleNamespace(type="search", query="MiniCode"),
            ),
        ],
    )

    items = _extract_response_output_items(response)

    assert items == [
        {
            "type": "reasoning",
            "index": 0,
            "id": "rs_1",
            "summary_count": 0,
            "has_encrypted_content": True,
        },
        {
            "type": "message",
            "index": 1,
            "id": "msg_1",
            "role": "assistant",
            "phase": "commentary",
            "content_types": ["output_text"],
        },
        {
            "type": "function_call",
            "index": 2,
            "id": "fc_1",
            "call_id": "call_1",
            "name": "read_file",
            "arguments_chars": 25,
        },
        {
            "type": "web_search_call",
            "index": 3,
            "id": "ws_1",
            "status": "completed",
            "action_type": "search",
        },
    ]
    assert "opaque-secret-reasoning" not in str(items)
    assert "do not copy me" not in str(items)


def test_safe_request_summary_keeps_protocol_params_only():
    summary = _safe_request_summary(
        model="gpt-5.4",
        wire_api="responses",
        tools=[{
            "type": "function",
            "function": {
                "name": "safe_tool",
                "description": "do not copy this description",
                "parameters": {
                    "type": "object",
                    "properties": {"path": {"type": "string", "description": "private path hint"}},
                },
            },
        }],
        request_params={
            "stream": True,
            "parallel_tool_calls": False,
            "seed": 29,
            "tool_choice": "auto",
            "messages": [{"role": "user", "content": "do not copy"}],
            "metadata": {"api_key": "secret"},
        },
    )

    assert summary["request_params"] == {
        "stream": True,
        "tool_choice": "auto",
        "parallel_tool_calls": False,
        "seed": 29,
    }
    assert summary["tool_names"] == ["safe_tool"]
    assert len(summary["tool_schema_hashes"]["safe_tool"]) == 12
    assert "do not copy" not in str(summary)
    assert "private path hint" not in str(summary)
    assert "secret" not in str(summary)


def test_responses_raw_done_includes_safe_provider_timeline():
    response_id = "resp_test_boundary"
    response_id_hash = hashlib.sha256(response_id.encode("utf-8")).hexdigest()[:12]

    async def fake_stream():
        yield SimpleNamespace(
            type="response.created",
            response=SimpleNamespace(
                id=response_id,
                status="in_progress",
                usage=None,
                output=[],
            ),
        )
        yield SimpleNamespace(
            type="response.output_item.added",
            output_index=0,
            item=SimpleNamespace(
                type="function_call",
                id="fc_1",
                call_id="call_1",
                name="shell_command",
                arguments='{"command":"do not copy"}',
            ),
        )
        yield SimpleNamespace(
            type="response.function_call_arguments.delta",
            item_id="fc_1",
            call_id="call_1",
            delta='{"command":"do not copy"}',
        )
        yield SimpleNamespace(
            type="response.function_call_arguments.done",
            item_id="fc_1",
            call_id="call_1",
            name="shell_command",
            arguments='{"command":"do not copy"}',
        )
        yield SimpleNamespace(
            type="response.completed",
            response=SimpleNamespace(
                id=response_id,
                status="completed",
                usage=SimpleNamespace(input_tokens=1, output_tokens=1),
                output=[
                    SimpleNamespace(
                        type="function_call",
                        id="fc_1",
                        call_id="call_1",
                        name="shell_command",
                        arguments='{"command":"do not copy"}',
                        status="completed",
                    )
                ],
            ),
        )

    adapter = OpenAIAdapter(
        LLMSettings(api_key="test", model="gpt-5.4", wire_api="responses"),
    )

    async def fake_create(_kwargs, **_options):
        return fake_stream()

    adapter._create_responses_request = fake_create  # type: ignore[method-assign]

    events = asyncio.run(_collect(adapter.stream_chat([LLMMessage(role="user", content="hello")])))
    done = [event for event in events if event.type == StreamEventType.DONE][0]
    timeline = done.raw["provider_timeline"]

    assert timeline == [
        {
            "event": "response.created",
            "response_id_hash": response_id_hash,
            "status": "in_progress",
            "finish_reason": "in_progress",
            "output_items_len": 0,
            "usage_present": False,
        },
        {
            "event": "response.output_item.added",
            "output_index": 0,
            "item_type": "function_call",
            "item_id": "fc_1",
            "call_id": "call_1",
            "name": "shell_command",
        },
        {
            "event": "response.function_call_arguments.delta",
            "item_id": "fc_1",
            "call_id": "call_1",
            "delta_chars": 25,
        },
        {
            "event": "response.function_call_arguments.done",
            "item_id": "fc_1",
            "call_id": "call_1",
            "arguments_chars": 25,
        },
        {
            "event": "response.completed",
            "response_id_hash": response_id_hash,
            "status": "completed",
            "finish_reason": "completed",
            "output_items_len": 1,
            "usage_present": True,
        },
    ]
    assert "do not copy" not in str(timeline)
    assert response_id not in str(timeline)
    assert response_id_hash in str(timeline)


def test_responses_stream_preserves_citations_when_completed_adds_usage():
    async def fake_stream():
        yield SimpleNamespace(type="response.output_text.delta", delta="Hello [1]")
        yield SimpleNamespace(
            type="response.output_text.done",
            annotations=[_annotation("https://example.com/source", "Source", 6, 9)],
        )
        yield SimpleNamespace(
            type="response.completed",
            response=SimpleNamespace(
                status="completed",
                usage=SimpleNamespace(input_tokens=11, output_tokens=3, reasoning_output_tokens=2),
                output=[
                    SimpleNamespace(
                        type="reasoning",
                        id="rs_done",
                        summary=[],
                        encrypted_content="opaque",
                    ),
                    SimpleNamespace(
                        type="message",
                        id="msg_done",
                        role="assistant",
                        phase="final_answer",
                        content=[SimpleNamespace(type="output_text", text="Hello [1]")],
                    ),
                ],
            ),
        )

    adapter = OpenAIAdapter(
        LLMSettings(api_key="test", model="gpt-5.4", wire_api="responses"),
    )

    async def fake_create(_kwargs, **_options):
        return fake_stream()

    adapter._create_responses_request = fake_create  # type: ignore[method-assign]

    async def collect():
        return [
            event
            async for event in adapter.stream_chat([LLMMessage(role="user", content="hello")])
        ]

    events = asyncio.run(collect())
    text = [
        event
        for event in events
        if event.type == StreamEventType.TEXT_CHUNK and event.content
    ]
    done = [event for event in events if event.type == StreamEventType.DONE]

    assert [event.content for event in text] == ["Hello [1]"]
    assert len(done) == 1
    assert done[0].raw["citations"] == [
        {"url": "https://example.com/source", "title": "Source", "range": [6, 9]},
    ]
    assert done[0].raw["usage"] == {
        "input_tokens": 11,
        "output_tokens": 3,
        "reasoning_output_tokens": 2,
    }
    assert done[0].raw["model"] == "gpt-5.4"
    assert done[0].raw["request_summary"] == {
        "model": "gpt-5.4",
        "wire_api": "responses",
        "metadata_keys": [],
        "prompt_cache_key_present": False,
        "prompt_cache_key_hash": "",
        "request_params": {
            "stream": True,
            "store": False,
            "include": ["reasoning.encrypted_content"],
            "tool_choice": "auto",
            "parallel_tool_calls": True,
            "reasoning": {"effort": "medium"},
        },
        "request_param_keys": [
            "include",
            "model",
            "parallel_tool_calls",
            "reasoning",
            "store",
            "stream",
            "tool_choice",
        ],
        "turn_aborted_marker_present": False,
        "instructions_len": 0,
        "instructions_hash": "",
        "instructions_full_hash": "",
        "instructions_sent_len": 0,
        "tools_len": 0,
        "tools_chars": 0,
        "tools_hash": "",
        "tool_names": [],
        "tool_schema_hashes": {},
        "largest_tools": [],
        "input_items_len": 1,
        "input_items_sent_len": 1,
        "input_items_logical_len": 1,
        "input_chars": 81,
        "largest_input_items": [{"index": 0, "type": "message", "role": "user", "content_hash": "4fcad3701385", "chars": 81}],
        "duplicate_input_content": [],
        "input_item_counts": {"message": 1},
    }
    assert done[0].raw["output_items"] == [
        {
            "type": "reasoning",
            "index": 0,
            "id": "rs_done",
            "summary_count": 0,
            "has_encrypted_content": True,
        },
        {
            "type": "message",
            "index": 1,
            "id": "msg_done",
            "role": "assistant",
            "phase": "final_answer",
            "content_types": ["output_text"],
        },
    ]
    assert "opaque" not in str(done[0].raw["output_items"])
    assert done[0].raw["safety"] == {
        "redacted_prompt": True,
        "has_encrypted_reasoning": True,
    }
    assert done[0].usage.reasoning_output_tokens == 2


def test_responses_stream_text_chunks_carry_message_phase():
    async def fake_stream():
        yield SimpleNamespace(
            type="response.output_item.added",
            output_index=0,
            item=SimpleNamespace(
                type="message",
                id="msg_final",
                role="assistant",
                phase="final_answer",
            ),
        )
        yield SimpleNamespace(
            type="response.output_text.delta",
            item_id="msg_final",
            output_index=0,
            delta="Final from provider.",
        )
        yield SimpleNamespace(
            type="response.completed",
            response=SimpleNamespace(
                status="completed",
                usage=SimpleNamespace(input_tokens=7, output_tokens=4),
                output=[],
            ),
        )

    adapter = OpenAIAdapter(
        LLMSettings(api_key="test", model="gpt-5.4", wire_api="responses"),
    )

    async def fake_create(_kwargs, **_options):
        return fake_stream()

    adapter._create_responses_request = fake_create  # type: ignore[method-assign]

    events = asyncio.run(_collect(adapter.stream_chat([LLMMessage(role="user", content="hello")])))
    text = [
        event
        for event in events
        if event.type == StreamEventType.TEXT_CHUNK and event.content
    ]
    lifecycle = [
        event
        for event in events
        if event.type == StreamEventType.TEXT_CHUNK and event.lifecycle
    ]

    assert [event.content for event in text] == ["Final from provider."]
    assert text[0].phase == "final_answer"
    assert text[0].raw["message_phase"] == "final_answer"
    assert [(event.item_id, event.lifecycle) for event in lifecycle] == [
        ("msg_final", "start"),
        ("msg_final", "delta"),
    ]


def test_responses_raw_done_request_summary_never_copies_prompt_or_secrets():
    async def fake_stream():
        yield SimpleNamespace(
            type="response.completed",
            response=SimpleNamespace(
                status="completed",
                usage=SimpleNamespace(input_tokens=1, output_tokens=1),
                output=[],
            ),
        )

    adapter = OpenAIAdapter(
        LLMSettings(api_key="test", model="gpt-5.4", wire_api="responses"),
    )

    async def fake_create(_kwargs, **_options):
        return fake_stream()

    adapter._create_responses_request = fake_create  # type: ignore[method-assign]

    events = asyncio.run(
        _collect(
            adapter.stream_chat(
                [
                    LLMMessage(role="system", content="VERY PRIVATE SYSTEM PROMPT"),
                    LLMMessage(role="user", content="hello"),
                ],
                tools=[{
                    "type": "function",
                    "function": {
                        "name": "secret_tool",
                        "description": "do not leak",
                        "parameters": {"type": "object"},
                    },
                }],
                metadata={"turn_id": "turn-1", "api_key": "secret"},
            )
        )
    )

    done = [event for event in events if event.type == StreamEventType.DONE][0]
    raw_text = str(done.raw)
    summary = done.raw["request_summary"]
    assert summary["instructions_len"] == len("VERY PRIVATE SYSTEM PROMPT")
    assert len(summary["instructions_hash"]) == 12
    assert len(summary["instructions_full_hash"]) == 12
    assert summary["tools_len"] == 1
    assert len(summary["tools_hash"]) == 12
    assert summary["tool_names"] == ["secret_tool"]
    assert len(summary["tool_schema_hashes"]["secret_tool"]) == 12
    assert summary["metadata_keys"] == ["turn_id"]
    assert summary["prompt_cache_key_present"] is False
    assert summary["prompt_cache_key_hash"] == ""
    assert summary["turn_aborted_marker_present"] is False
    assert summary["request_params"] == {
        "stream": True,
        "store": False,
        "include": ["reasoning.encrypted_content"],
        "tool_choice": "auto",
            "parallel_tool_calls": True,
            "reasoning": {"effort": "medium"},
    }
    assert "metadata" not in summary
    assert "VERY PRIVATE SYSTEM PROMPT" not in raw_text
    assert "minicode-" not in raw_text
    assert "api_key" not in raw_text
    assert "hidden" not in raw_text
    assert "do not leak" not in raw_text


def test_safe_request_summary_flags_turn_aborted_without_copying_text():
    summary = _safe_request_summary(
        model="gpt-5.4",
        wire_api="responses",
        input_items=[
            {
                "role": "user",
                "content": [
                    {
                        "type": "input_text",
                        "text": "<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>",
                    }
                ],
            }
        ],
    )

    assert summary["turn_aborted_marker_present"] is True
    assert "interrupted the previous turn" not in str(summary)


def test_tool_argument_bridge_event_bounds_oversized_and_cumulative_args_without_truncating_live_calls():
    import pytest
    from backend.agent.loop_process_events import model_process_text_event
    from backend.agent.message import AgentEvent
    from backend.agent.provider_event_projection import (
        ProviderProjectionResult,
        bound_stream_event_data,
        project_non_text_provider_event,
    )
    from backend.agent.provider_stream_event_dispatch import dispatch_provider_event
    from backend.agent.stream_attempt import ProviderTextItem, StreamAttemptState, StreamTextState
    from backend.agent.tool_stream_tracker import StreamingToolTracker
    from backend.conversations.public_projection import project_public_tool_call
    from backend.llm.base import ToolCallDeltaEvent, ToolCallEvent, ToolCallStartEvent
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.tools.registry import ToolRegistry

    huge_patch = "*** Begin Patch\n*** Add File: giant.txt\n+" + ("X" * 350_000) + "\n*** End Patch"

    async def collect_projection(events, *, with_commentary: bool = False):
        stream_state = StreamAttemptState()
        stream_text = StreamTextState(iteration_id="iter:1")
        tracker = StreamingToolTracker()
        registry = ToolRegistry()
        ctx = ToolExecutionContext(permission=PermissionContext(mode="bypass"))
        emitted = []
        if with_commentary:
            text_item = ProviderTextItem(["Applying large patch."])
            started = stream_text.start_agent_message(source="commentary", text_item=text_item)
            if started:
                emitted.append(started)
            emitted.extend(
                stream_text.project_agent_message_delta(
                    "Applying large patch.",
                    text_item=text_item,
                    source="commentary",
                )
            )
        for ev in events:
            async for item in project_non_text_provider_event(
                ev,
                stream_state=stream_state,
                stream_text=stream_text,
                live_text_streaming=False,
                tool_tracker=tracker,
                tool_registry=registry,
                tool_context=ctx,
                process_event_factory=model_process_text_event,
            ):
                if not isinstance(item, ProviderProjectionResult):
                    emitted.append(item)
        return emitted, stream_state, tracker

    async def run_scenarios():
        # 1. Single oversized fragmented apply_patch (~350KB)
        ev_list = [
            StreamEvent(type=StreamEventType.TOOL_CALL_START, tool_call_start=ToolCallStartEvent(id="call-huge", name="apply_patch")),
            StreamEvent(type=StreamEventType.TOOL_CALL_DELTA, tool_call_delta=ToolCallDeltaEvent(id="call-huge", partial_arguments=huge_patch[:2048])),
            StreamEvent(
                type=StreamEventType.TOOL_CALL,
                tool_calls=[ToolCallEvent(id="call-huge", name="apply_patch", arguments={"patch": huge_patch})],
                tool_calls_final=True,
            ),
        ]
        emitted, stream_state, tracker = await collect_projection(ev_list)
        bridge = [e for e in emitted if e.type == "stream_event" and e.data.get("event_type") == "tool_only_assistant"]
        assert len(bridge) == 1
        bridged_patch = bridge[0].data["data"]["tool_calls"][0]["arguments"]["patch"]
        assert len(bridged_patch) <= 262_144
        assert "[truncated" in bridged_patch
        assert stream_state.tool_calls[0].arguments["patch"] == huge_patch
        assert tracker.tracked_tools["call-huge"].tool_call.arguments["patch"] == huge_patch

        # 2. Prefaced commentary + 350KB patch + public projection
        emitted_c, state_c, _ = await collect_projection([ev_list[-1]], with_commentary=True)
        assert state_c.tool_calls[0].arguments["patch"] == huge_patch
        assert any(e.data.get("tool_calls") for e in emitted_c if isinstance(e.data, dict))
        projected_public = project_public_tool_call({"id": "call-huge", "name": "apply_patch", "args": {"patch": huge_patch}})
        assert len(projected_public["args"]["patch"]) <= 262_144

        # 3. Multiple parallel tool calls cumulatively > 262KB without starving smaller call
        multi_calls = [
            ToolCallEvent(id="call-m1", name="write_file", arguments={"file_path": "a.txt", "content": "A" * 180_000}),
            ToolCallEvent(id="call-m2", name="write_file", arguments={"file_path": "b.txt", "content": "B" * 180_000}),
            ToolCallEvent(id="call-m3", name="read_file", arguments={"file_path": "keep.py"}),
        ]
        emitted_m, state_m, tracker_m = await collect_projection([
            StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=multi_calls, tool_calls_final=True),
        ])
        bridge_m = [e for e in emitted_m if e.type == "stream_event" and e.data.get("event_type") == "tool_only_assistant"][0]
        bridged_calls = bridge_m.data["data"]["tool_calls"]
        assert len(bridged_calls) == 3
        assert bridged_calls[2]["arguments"]["file_path"] == "keep.py"
        assert state_m.tool_calls[0].arguments["content"] == "A" * 180_000
        assert state_m.tool_calls[1].arguments["content"] == "B" * 180_000
        assert tracker_m.tracked_tools["call-m2"].tool_call.arguments["content"] == "B" * 180_000

        # 4. Raw provider event dispatch bounds raw payload instead of aborting
        raw_nested: dict[str, object] = {"leaf": "L" * 20_000}
        for i in range(15):
            raw_nested = {f"k{i}": raw_nested}
        raw_event = {"oversized_args": huge_patch, "deep": raw_nested}
        dispatched = []
        async for out in dispatch_provider_event(
            StreamEvent(type=StreamEventType.TRANSPORT_ACTIVITY, raw=raw_event),
            llm=SimpleNamespace(),
            provider_attempt=SimpleNamespace(started_at=1),
            iteration_id_value="iter:1",
            state=SimpleNamespace(),
            context_builder=None,
            turn_kernel=SimpleNamespace(observe_provider_first_event=lambda *a, **kw: asyncio.sleep(0)),
            tool_context=ToolExecutionContext(permission=PermissionContext(), cancel_event=None),
            stream_iter=None,
            stream_state=StreamAttemptState(),
            stream_text=StreamTextState(iteration_id="iter:1"),
            tool_tracker=StreamingToolTracker(),
            tool_registry=ToolRegistry(),
            settings=SimpleNamespace(live_text_streaming=False),
            provider_completion=None,
            prompt_cache_safe_params={},
            tool_batch_count=0,
            iteration_limit=4,
            usage=None,
            finish_reason="",
            response_phase="",
            awaiting_trailing_tool_done=False,
            visible_text_sanitizer=None,
            thinking_chars=0,
        ):
            if isinstance(out, AgentEvent):
                dispatched.append(out)
        assert len(dispatched) == 1 and dispatched[0].type == "stream_event"

        # 5. Direct AgentEvent.stream_event still enforces structure/depth/size budgets
        with pytest.raises(ValueError, match="budget"):
            AgentEvent.stream_event(provider="test", event_type="raw", data={"huge": "Z" * 300_000})
        with pytest.raises(ValueError, match="budget"):
            AgentEvent.stream_event(provider="test", event_type="raw", data=raw_nested)
        bounded_ev = AgentEvent.stream_event(provider="test", event_type="raw", data=bound_stream_event_data(raw_nested))
        assert bounded_ev.type == "stream_event"

    asyncio.run(run_scenarios())
