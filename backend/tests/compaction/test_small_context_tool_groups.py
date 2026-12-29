from __future__ import annotations

import asyncio

from backend.agent.compaction import format_compaction_history
from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.config import AgentSettings, TokenBudget
from backend.llm.base import LLMMessage, ToolCallEvent, UsageInfo


def test_small_window_compacts_an_oversized_final_tool_group_without_orphans(tmp_path):
    import json
    from backend.tests.compaction.test_source_local_compaction_summary import message, responses_receiver

    async def scenario():
        summary = message("source-summary", "Preserve public API; TAIL_SENTINEL found in the full scheduler source.")
        events = [{"type": "response.output_item.done", "output_index": 0, "item": summary}]
        async with responses_receiver(tmp_path / "wire", events) as (model, requests, errors):
            builder = ContextBuilder(TokenBudget(total=24000), AgentSettings(compaction_keep_recent_tokens=6000), llm=model)
            prompt = "Repair the scheduler; preserve the public API."
            await builder.start_turn(prompt, AgentState(user_message=prompt))
            builder.append_assistant_tool_calls([ToolCallEvent(id="large-read", name="read_file", arguments={"file_path": "scheduler.py"})])
            # Reproduce oversized history already persisted by an older runtime.
            snapshot = builder.export_snapshot()
            snapshot["history"].append({"role": "tool", "name": "read_file", "tool_call_id": "large-read",
                "content": "source output " * 4500 + "TAIL_SENTINEL"})
            builder.load_snapshot(snapshot)
            await builder.compact()
            history = builder.export_snapshot()["history"]
            assert not errors and len(requests) == 1
            wire_history = json.dumps(requests[0]["input"])
            assert "TAIL_SENTINEL" in wire_history and "large-read" in wire_history
            assert requests[0]["tools"] == [] and requests[0]["stream"] is True
            assert all(not entry.get("tool_calls") and entry["role"] != "tool" for entry in history)
            assert any("preserve the public API" in entry["content"] for entry in history)
            assert builder.export_snapshot()["compaction_count"] == 1

    asyncio.run(scenario())


def test_compaction_tail_keeps_small_complete_tool_group():
    from backend.tools.base import ToolResult
    builder = ContextBuilder()
    builder.append_user("Old history " * 3000)
    builder.append_assistant_tool_calls([ToolCallEvent(id="small-read", name="read_file", arguments={"file_path": "a.py"})])
    builder.append_tool_result("small-read", "read_file", ToolResult(content="small source"))
    assert builder._compaction_cut(500) == 1


def test_restored_files_share_small_window_with_tool_schemas_and_runtime_guidance(tmp_path):
    from backend.tests.context.test_codex_context_window import WindowModel

    state = AgentState(user_message="continue the repair", workspace_root=tmp_path)
    state.tool_runtime_guidance = "Tool usage guidance. " * 500
    for index in range(4):
        path = tmp_path / f"source{index}.py"
        path.write_text("print('source line')\n" * 2500, encoding="utf-8")
        state.record_tool_call("read_file", {"file_path": path.name}, "ok")
    builder = ContextBuilder(TokenBudget(total=24000), llm=WindowModel([], window=24000), workspace_root=tmp_path)
    builder.append_user("Compaction checkpoint: repair the bug without changing the public API.")
    schemas = [{"type": "function", "function": {"name": "large_schema", "description": "schema " * 4500,
                "parameters": {"type": "object", "properties": {}}}}]
    builder.get_budget_snapshot(state, tool_schemas=schemas)
    builder._restore_recent_files_after_compaction(state)
    notes = builder.export_snapshot()["persistent_notes"]
    assert any(note["kind"] == "post_compaction_restore" for note in notes)
    assert not builder.needs_compaction(state, tool_schemas=schemas)


def test_small_window_uses_source_history_projection_without_externalizing_native_output(tmp_path, monkeypatch):
    from backend.agent import tool_result_persistence as persistence
    from backend.tools.base import ToolResult
    storage = tmp_path / "results"
    monkeypatch.setattr(persistence, "TOOL_RESULT_DATA_DIR", storage)
    builder = ContextBuilder(TokenBudget(total=24000), workspace_root=tmp_path, conversation_id="small-window")
    builder.append_user("Inspect source")
    builder.append_assistant_tool_calls([ToolCallEvent(id="small", name="exec_command", arguments={"cmd": "cat small.py"})])
    builder.append_tool_result("small", "exec_command", ToolResult(content="already read", native_tool_output="already read"))
    existing = builder._history[-1].content
    state = AgentState(user_message="Inspect source", workspace_root=tmp_path)
    builder.begin_provider_request(asyncio.run(builder.build(state)), [])
    builder.record_actual_usage(UsageInfo(input_tokens=12000))
    builder.append_assistant_tool_calls([ToolCallEvent(id="large", name="exec_command", arguments={"cmd": "cat large.py"})])
    source = "source line\n" * 3500 + "EXACT_END"
    result = ToolResult(content=source, native_tool_output=source)
    builder.append_tool_result("large", "exec_command", result)
    projected = builder._history[-1]
    assert projected.content.startswith("source line\n") and projected.content.endswith("EXACT_END")
    assert "chars truncated" in projected.content
    assert projected.native_tool_output == projected.content
    # Source's 20% serialization allowance retains 12,000 bytes of text;
    # the omission marker is outside that allowance.
    assert len(projected.content.encode()) == 12000 + len(f"…{len(source) - 12000} chars truncated…".encode())
    assert "<persisted-output>" not in projected.content and "Full output saved to:" not in projected.content
    assert result.content == source and result.native_tool_output == source
    assert next(message.content for message in builder._history if message.tool_call_id == "small") == existing
    assert builder._last_actual_prompt_tokens == 12000
    stored = list(storage.glob("large_*.txt"))
    assert stored == []


def test_compaction_serializes_assistant_tool_calls() -> None:
    transcript = format_compaction_history([
        LLMMessage(
            role="assistant",
            content="",
            tool_calls=[ToolCallEvent(
                id="call-1",
                name="read_file",
                arguments={"file_path": "README.md"},
            )],
        ),
    ])

    assert transcript == (
        '[Assistant tool calls]: read_file(file_path="README.md") [call_id="call-1"]'
    )
