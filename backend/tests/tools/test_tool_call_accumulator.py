"""Regression tests for streamed tool-call argument accumulation.

DeepSeek (and other OpenAI-compatible gateways) stream a tool call as a first
delta carrying `id` + `name` with empty arguments, followed by deltas that carry
only argument fragments keyed by `index` (no `id`, no `name`). The accumulator
must merge these into a single call; an earlier id-keyed implementation split
them, producing a call with empty args (which then failed required-arg
validation, e.g. read_file "missing file_path").
"""

import json

import pytest

from backend.llm.openai_adapter import _ToolCallAccumulator


def test_split_id_then_args_only_deltas_merge():
    """First delta: id+name, empty args. Later deltas: args only, index only."""
    acc = _ToolCallAccumulator()
    acc.feed({"id": "call_abc", "function": {"name": "read_file", "arguments": ""}}, 0)
    acc.feed({"id": "", "function": {"arguments": '{"file'}}, 0)
    acc.feed({"id": "", "function": {"arguments": '_path": '}}, 0)
    acc.feed({"id": "", "function": {"arguments": '"src/foo.py"}'}}, 0)

    events = acc.finalize()
    assert len(events) == 1
    assert events[0].id == "call_abc"
    assert events[0].name == "read_file"
    assert events[0].arguments == {"file_path": "src/foo.py"}


def test_parallel_calls_on_distinct_indices():
    acc = _ToolCallAccumulator()
    acc.feed({"id": "c1", "function": {"name": "read_file", "arguments": ""}}, 0)
    acc.feed({"id": "c2", "function": {"name": "grep_files", "arguments": ""}}, 1)
    acc.feed({"id": "", "function": {"arguments": '{"file_path":"a.py"}'}}, 0)
    acc.feed({"id": "", "function": {"arguments": '{"pattern":"foo"}'}}, 1)

    events = acc.finalize()
    assert len(events) == 2
    assert events[0].arguments == {"file_path": "a.py"}
    assert events[1].arguments == {"pattern": "foo"}


def test_single_delta_full_args():
    acc = _ToolCallAccumulator()
    acc.feed({"id": "x", "function": {"name": "run_command", "arguments": '{"command":"ls"}'}}, 0)

    events = acc.finalize()
    assert len(events) == 1
    assert events[0].arguments == {"command": "ls"}


def test_complete_arguments_ignore_repeated_provider_snapshot():
    """A compatibility gateway may repeat a completed argument document."""
    acc = _ToolCallAccumulator()
    arguments = '{"content":"hello","file_path":"demo.txt"}'
    acc.feed({"id": "x", "function": {"name": "write_file", "arguments": arguments}}, 0)
    acc.feed({"id": "", "function": {"arguments": arguments}}, 0)

    events = acc.finalize()

    assert len(events) == 1
    assert events[0].arguments == {"content": "hello", "file_path": "demo.txt"}
    assert events[0].arguments_repaired is False


def test_incomplete_arguments_are_not_guessed_when_snapshot_repeats():
    acc = _ToolCallAccumulator()
    truncated = '{"content":"unfinished'
    acc.feed({"id": "x", "function": {"name": "write_file", "arguments": truncated}}, 0)
    acc.feed({"id": "", "function": {"arguments": truncated}}, 0)

    events = acc.finalize()

    assert len(events) == 1
    assert events[0].arguments_repaired is True


def test_index_reused_for_second_sequential_call():
    """A different id on an already-seen index is a new (sequential) call."""
    acc = _ToolCallAccumulator()
    acc.feed({"id": "a", "function": {"name": "read_file", "arguments": '{"file_path":"a.py"}'}}, 0)
    acc.feed({"id": "b", "function": {"name": "read_file", "arguments": '{"file_path":"b.py"}'}}, 0)

    events = acc.finalize()
    assert len(events) == 2
    assert {e.arguments["file_path"] for e in events} == {"a.py", "b.py"}


def test_reused_index_routes_following_fragments_to_the_new_call():
    acc = _ToolCallAccumulator()
    acc.feed({"id": "first", "function": {"name": "read_file", "arguments": '{"file_path":"a.py"}'}}, 0)
    acc.feed({"id": "second", "function": {"name": "write_file", "arguments": ""}}, 0)
    acc.feed({"function": {"arguments": '{"file_path":"b.py",'}}, 0)
    acc.feed({"function": {"arguments": '"content":"new"}'}}, 0)

    events = acc.finalize()
    assert [(event.id, event.name, event.arguments) for event in events] == [
        ("first", "read_file", {"file_path": "a.py"}),
        ("second", "write_file", {"file_path": "b.py", "content": "new"}),
    ]


def test_name_before_id_starts_once_when_both_fields_arrive():
    acc = _ToolCallAccumulator()
    starts = [acc.feed({"function": {"name": "read_file", "arguments": '{"file_path":'}}, 0)[0]]
    starts.append(acc.feed({"id": "late-id", "function": {"arguments": '"a.py"'}}, 0)[0])
    starts.append(acc.feed({"function": {"arguments": "}"}}, 0)[0])

    assert starts == [False, True, False]
    assert acc.finalize()[0].arguments == {"file_path": "a.py"}


@pytest.mark.parametrize("width", [1, 7, 257])
def test_quotes_escapes_and_nested_objects_survive_every_fragment_boundary(width):
    arguments = {
        "code": 'const value = {name: "任务", path: "C:\\workspace\\file"};\n' * 30,
        "options": [{"text": 'escaped \\"quote" and }{[]', "enabled": True}, None],
    }
    encoded = json.dumps(arguments, ensure_ascii=False)
    acc = _ToolCallAccumulator()
    acc.feed({"id": "nested", "function": {"name": "tool_exec"}}, 0)
    for offset in range(0, len(encoded), width):
        _, _, slot = acc.feed({"function": {"arguments": encoded[offset:offset + width]}}, 0)
        if offset % (width * 23) == 0:
            assert slot.arguments == encoded[:offset + width]
    event = acc.finalize()[0]
    assert event.arguments == arguments
    assert event.arguments_repaired is False


def test_streamed_long_code_does_not_reparse_each_partial_prefix(monkeypatch):
    from backend.llm import openai_streaming

    arguments = {"code": 'const value = {name: "task", values: [1, 2, 3]};\n' * 2400}
    encoded = json.dumps(arguments)
    parse_lengths = []
    parse = json.loads

    def observe(value, *args, **kwargs):
        parse_lengths.append(len(value))
        return parse(value, *args, **kwargs)

    monkeypatch.setattr(openai_streaming.json, "loads", observe)
    acc = _ToolCallAccumulator()
    acc.feed({"id": "long", "function": {"name": "tool_exec"}}, 0)
    for offset in range(0, len(encoded), 13):
        acc.feed({"function": {"arguments": encoded[offset:offset + 13]}}, 0)
    event = acc.finalize()[0]

    assert event.arguments == arguments
    assert len(parse_lengths) <= 2
    assert all(length == len(encoded) for length in parse_lengths)


def test_split_complete_object_ignores_equivalent_gateway_snapshot():
    acc = _ToolCallAccumulator()
    encoded = '{"file_path":"demo.txt","content":"hello"}'
    acc.feed({"id": "snapshot", "function": {"name": "write_file", "arguments": encoded[:19]}}, 0)
    acc.feed({"function": {"arguments": encoded[19:]}}, 0)
    acc.feed({"function": {"arguments": ' { "content": "hello", "file_path": "demo.txt" } '}}, 0)
    acc.feed({"function": {"arguments": "\n\t"}}, 0)

    event = acc.finalize()[0]
    assert event.arguments == {"file_path": "demo.txt", "content": "hello"}
    assert event.arguments_repaired is False


def test_incomplete_parallel_slot_keeps_evidence_without_corrupting_complete_call():
    acc = _ToolCallAccumulator()
    acc.feed({"id": "complete", "function": {"name": "read_file", "arguments": '{"file_path":"a.py"}'}}, 0)
    acc.feed({"function": {"arguments": '{"file_path":"b.py"}'}}, 1)

    events = acc.finalize()
    assert len(events) == 1
    assert events[0].id == "complete"
    assert events[0].arguments == {"file_path": "a.py"}
    assert acc.dropped_incomplete == [{"key": "idx:1", "has_id": False, "has_name": False, "raw_arg_len": 20}]
