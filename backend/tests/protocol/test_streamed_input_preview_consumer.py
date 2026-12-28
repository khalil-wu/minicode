"""Input previews retain parser semantics without reparsing string interiors."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

from pydantic_core import from_json
import pytest

from backend.agent.message import AgentEvent
from backend.agent.provider_event_projection import project_non_text_provider_event
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.llm.base import (
    StreamEvent,
    StreamEventType,
    ToolCallDeltaEvent,
    ToolCallEvent,
    ToolCallStartEvent,
)
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.code_execution import ToolExecTool
from backend.tools.registry import CapabilityRegistry
from backend.tools import streamed_input_preview
from backend.tools.streamed_input_preview import StreamedInputPreviewConsumer
from backend.tools.write_file import WriteFileTool


def _copy_preview(args, context=None, prior=None):
    return dict(args)


def _project(event, state, registry, context=None, accepted=None):
    async def collect():
        return [
            item
            async for item in project_non_text_provider_event(
                event,
                stream_state=state,
                stream_text=StreamTextState(iteration_id="preview-iteration"),
                live_text_streaming=True,
                tool_tracker=SimpleNamespace(add_tools=(accepted.extend if accepted is not None else lambda _: None)),
                tool_registry=registry,
                tool_context=context,
                process_event_factory=lambda **_: None,
            )
            if isinstance(item, AgentEvent)
        ]

    return asyncio.run(collect())


def _start(call_id, tool_name):
    return StreamEvent(
        type=StreamEventType.TOOL_CALL_START,
        tool_call_start=ToolCallStartEvent(id=call_id, name=tool_name),
    )


def _delta(call_id, arguments):
    return StreamEvent(
        type=StreamEventType.TOOL_CALL_DELTA,
        tool_call_delta=ToolCallDeltaEvent(id=call_id, partial_arguments=arguments),
    )


def test_tool_without_preview_never_parses_its_streamed_code(monkeypatch):
    def unexpected_parse(*args, **kwargs):
        raise AssertionError("A tool without an input consumer must not parse previews")

    monkeypatch.setattr(streamed_input_preview, "from_json", unexpected_parse)
    registry = CapabilityRegistry()
    registry.register(ToolExecTool())
    state = StreamAttemptState()
    _project(_start("exec", "tool_exec"), state, registry)
    assert state.partial_tool_previews["exec"] is None
    args = {"code": 'const value = {name: "task", data: [1, 2, 3]};\n' * 2500}
    encoded = json.dumps(args)
    for end in range(128, len(encoded) + 128, 128):
        assert _project(_delta("exec", encoded[:end]), state, registry) == []

    accepted = []
    _project(StreamEvent(
        type=StreamEventType.TOOL_CALL,
        tool_calls=[ToolCallEvent(id="exec", name="tool_exec", arguments=args)],
        tool_calls_committed=True,
    ), state, registry, accepted=accepted)
    assert accepted[0].arguments is args
    assert state.tool_calls[0].arguments == args
    assert state.partial_tool_previews == {}


@pytest.mark.parametrize("width", [1, 7, 128])
def test_consumer_matches_partial_parser_at_quote_escape_and_value_boundaries(width):
    arguments = {
        "file_path": "任务/game.html",
        "content": 'const value = {name: "task", path: "C:\\workspace\\file"};\n' * 8,
        "limit": 12345,
        "enabled": True,
        "nothing": None,
        "nested": {"items": [{"text": '\\" }{[]', "value": -1.2e10}, [1, 2, 3]]},
    }
    encoded = json.dumps(arguments, ensure_ascii=False)
    consumer = StreamedInputPreviewConsumer(_copy_preview)
    expected = []
    actual = []
    prior = None
    for end in range(width, len(encoded) + width, width):
        snapshot = encoded[:end]
        try:
            parsed = from_json(snapshot, allow_partial=True)
        except ValueError:
            parsed = {}
        if parsed and parsed != prior:
            expected.append(parsed)
            prior = parsed
        preview = consumer.consume(snapshot)
        if preview is not None:
            actual.append(preview)

    assert actual == expected
    assert actual[-1] == arguments
    assert consumer.finish(arguments) is None


def test_replaced_snapshot_resets_string_scan_and_preserves_new_arguments():
    consumer = StreamedInputPreviewConsumer(_copy_preview)
    assert consumer.consume('{"file_path":"a.py","content":"unfinished') == {"file_path": "a.py"}
    assert consumer.consume('{"file_path":"b.py","content":"replaced"}') == {
        "file_path": "b.py", "content": "replaced",
    }
    assert consumer.consume('{"file_path":"b.py","content":"replaced"}') is None
    assert consumer.consume('{"file_path":"c.py"}') == {"file_path": "c.py"}


def test_long_write_input_parses_completed_values_and_reuses_the_file_baseline(tmp_path, monkeypatch):
    target = tmp_path / "page.txt"
    target.write_text("before one\nbefore two\n", encoding="utf-8")
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path)
    tool = WriteFileTool()
    consumer = tool.create_streamed_input_preview_consumer(context)
    args = {"file_path": str(target), "content": "line one\n" * 12000}
    encoded = json.dumps(args)
    parse_sizes = []
    reads = []
    read_text = Path.read_text

    def observe_parse(value, *positional, **named):
        parse_sizes.append(len(value))
        return from_json(value, *positional, **named)

    def observe_read(path, *positional, **named):
        reads.append(path)
        return read_text(path, *positional, **named)

    monkeypatch.setattr(streamed_input_preview, "from_json", observe_parse)
    monkeypatch.setattr(Path, "read_text", observe_read)
    previews = []
    for end in range(128, len(encoded) + 128, 128):
        preview = consumer.consume(encoded[:end])
        if preview is not None:
            previews.append(preview)

    assert len(parse_sizes) <= 4
    assert previews[-1]["diff"] == {"plus": 12001, "minus": 3}
    assert reads == [target]
    assert consumer.finish(args) is None
    assert reads == [target]


def test_commit_flushes_the_last_unpublished_input_without_parsing_or_leaking_body(tmp_path, monkeypatch):
    target = tmp_path / "page.txt"
    target.write_text("before one\nbefore two\n", encoding="utf-8")
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path)
    registry = CapabilityRegistry()
    registry.register(WriteFileTool())
    state = StreamAttemptState()
    _project(_start("write", "write_file"), state, registry, context)
    args = {"file_path": str(target), "content": "one\ntwo\nthree\n"}
    prefix = json.dumps(args)[:-13]
    _project(_delta("write", prefix), state, registry, context)

    def unexpected_parse(*args, **kwargs):
        raise AssertionError("Committed arguments have already been parsed by the provider")

    monkeypatch.setattr(streamed_input_preview, "from_json", unexpected_parse)
    call = ToolCallEvent(id="write", name="write_file", arguments=args)
    accepted = []
    events = _project(StreamEvent(
        type=StreamEventType.TOOL_CALL,
        tool_calls=[call],
        tool_calls_committed=True,
    ), state, registry, context, accepted)
    previews = [event.data for event in events if event.type == "tool_call"]
    assert len(previews) == 1
    assert previews[0]["id"] == "write"
    assert previews[0]["args"] == {"file_path": str(target)}
    assert previews[0]["diff"] == {"plus": 4, "minus": 3}
    assert previews[0]["iteration_id"] == "preview-iteration"
    assert previews[0]["step_id"] == "write"
    assert accepted == [call]
    assert state.tool_calls[0].arguments is args
    assert state.partial_tool_previews == {}
    final_events = _project(StreamEvent(
        type=StreamEventType.TOOL_CALL,
        tool_calls=[call],
        tool_calls_final=True,
    ), state, registry, context)
    assert not any(event.type == "tool_call" for event in final_events)


def test_abandoned_preview_consumers_are_cleared_with_their_real_pending_calls(tmp_path):
    registry = CapabilityRegistry()
    registry.register(WriteFileTool())
    state = StreamAttemptState()
    _project(_start("write", "write_file"), state, registry)
    _project(_delta("write", '{"file_path":"page.txt","content":"partial'), state, registry)
    assert state.partial_tool_previews["write"] is not None
    state.reset_provider_payload()
    assert state.partial_tool_names == {}
    assert state.partial_tool_previews == {}
