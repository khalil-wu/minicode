from __future__ import annotations

import json
from dataclasses import replace

import pytest

from backend.agent.code_execution import CodeExecutionRuntime
from backend.agent.code_execution_store import CodeCellReceipt, CodeExecutionStore
from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import ExecutionJournal
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.query_journal import QueryJournalRecorder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.tool_execution import run_tool, store_result
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings, TokenBudget
from backend.hooks.manager import HookManager, HookResult
from backend.hooks.models import HookContext
from backend.llm.anthropic_adapter import AnthropicAdapter
from backend.llm.base import ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter, _openai_chat_messages
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.code_execution import _present_result
from backend.tools.registry import ToolRegistry


PRE_CONTEXT = "\nNESTED_PRE_HOOK_FIXTURE\n"
POST_CONTEXT = "\nNESTED_POST_HOOK_FIXTURE\n"
POST_FEEDBACK = "NESTED_POST_FEEDBACK_FIXTURE"
PRE_METADATA = {"provenance": {"type": "harness", "hook": True}}
POST_METADATA = {"provenance": {"type": "tool", "namespace": "mcp__fixture"}}


class _ContextHooks(HookManager):
    async def run_pre_tool(self, *_args, **_kwargs):
        return HookResult(additional_contexts=(HookContext(PRE_CONTEXT, PRE_METADATA),))

    async def run_post_tool(self, *_args, **_kwargs):
        return HookResult(additional_contexts=(HookContext(POST_CONTEXT, POST_METADATA),), feedback=POST_FEEDBACK)


class _NestedReadTool(BaseTool):
    name = "fixture_read"
    description = "Read a fixture through the normal tool runtime"
    read_only = True
    permission = PermissionLevel.AUTO

    def get_schema(self):
        return ToolSchema(self.name, self.description, {"type": "object", "properties": {}})

    async def execute(self, args, context=None):
        return ToolResult("actual nested output")


@pytest.mark.parametrize("output", ["", "small output", "x" * 1000])
@pytest.mark.asyncio
async def test_nested_hook_context_reaches_model_once_independent_of_selected_output_budget(tmp_path, output):
    runtime = object.__new__(CodeExecutionRuntime)
    runtime.store = CodeExecutionStore()
    runtime.state = AgentState(user_message="fixture")
    model = object.__new__(OpenAIAdapter)
    model._settings = LLMSettings(provider="openai", model="gpt-5.2", api_key="fixture", wire_api="responses")
    model._remote_compaction_support = None
    model._content_item_kinds_enabled = True
    budget = TokenBudget(total=200000, response_reserve=1000)
    execution = ModelExecutionSnapshot(
        config=AppConfig(llm=model._settings, token_budget=budget), llm=model,
        provider="openai", model=model._settings.model,
    )
    builder = ContextBuilder(llm=model, token_budget=budget)
    hooks = _ContextHooks()
    registry = ToolRegistry()
    registry.register(_NestedReadTool())
    context = ToolExecutionContext(
        permission=PermissionContext(mode="bypass"), conversation_id="owner", workspace_root=tmp_path,
        artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        llm=model, model_execution=execution, tool_registry=registry,
        run_context=RunContext(context_builder=builder, hook_manager=hooks, model_execution=execution),
    )
    runtime.tool_context = context
    try:
        call = ToolCallEvent(id="cell-first", name="tool_exec", arguments={})
        builder.append_user("fixture")
        builder.append_assistant_tool_calls([call])
        nested_call = ToolCallEvent(id="nested-read", name="fixture_read", arguments={})
        nested_context = replace(context, result_sink=lambda _call, _result: None)
        nested_result = await run_tool(nested_call, registry, nested_context)
        assert not nested_result.is_error, nested_result.content
        nested_event = store_result(nested_call, nested_result, builder, runtime.state,
                                    tool_ctx=nested_context, tool_registry=registry)
        # Additional contexts are independent records on the issuing session;
        # successful post feedback does not replace a nested return value.
        hook_messages = [message for message in builder._history
                         if message.content_kind == "hooks.additional_context"]
        assert [(message.role, message.content) for message in hook_messages] == [
            ("developer", PRE_CONTEXT), ("developer", POST_CONTEXT),
        ]
        assert [message.content_metadata for message in hook_messages] == [PRE_METADATA, POST_METADATA]
        assert nested_result.content == "actual nested output"
        assert nested_result.post_tool_use_output.feedback == POST_FEEDBACK
        assert nested_result.post_tool_use_output.should_block is False
        runtime.store.receipts["cell"] = CodeCellReceipt(
            id="cell", status="completed", error="", discarded_calls=0,
            output=[{"kind": "text", "text": output}] if output else [],
        )
        result = await _present_result(await runtime.wait("cell", yield_time_ms=0), context, 64, "tool_exec")
        assert "hook_context" not in json.loads(result.content)
        event = store_result(call, result, builder, runtime.state, tool_ctx=context)
        assert [message.role for message in builder._history] == [
            "user", "assistant", "tool", "developer", "developer",
        ]
        responses = model._build_responses_input(builder._history)
        chat = _openai_chat_messages(builder._history)
        anthropic_system, anthropic_messages = AnthropicAdapter._convert_messages(builder._history)
        developer_items = [item for item in responses if item.get("role") == "developer"]
        assert [item["content"] for item in developer_items] == [
            [{"type": "input_text", "text": PRE_CONTEXT}],
            [{"type": "input_text", "text": POST_CONTEXT}],
        ]
        assert [item["internal_chat_message_metadata_passthrough"] for item in developer_items] == [
            {"content_item_kinds": ["hooks.additional_context"], "content_item_metadata": [PRE_METADATA]},
            {"content_item_kinds": ["hooks.additional_context"], "content_item_metadata": [POST_METADATA]},
        ]
        assert [item["content"] for item in chat if item["role"] == "developer"] == [
            PRE_CONTEXT, POST_CONTEXT,
        ]
        # Mid-history developer hook contexts stay in trailing Anthropic messages
        # (not hoisted into system) to preserve prompt-cache prefix invariance,
        # and never leak into tool_result blocks or summaries.
        assert PRE_CONTEXT.strip() not in anthropic_system
        assert POST_CONTEXT.strip() not in anthropic_system
        assert POST_FEEDBACK not in anthropic_system
        anthropic_wire = json.dumps(anthropic_messages, ensure_ascii=False)
        assert anthropic_wire.count(PRE_CONTEXT.strip()) == 1
        assert anthropic_wire.count(POST_CONTEXT.strip()) == 1
        assert POST_FEEDBACK not in anthropic_wire
        anthropic_tool_results = [
            block
            for msg in anthropic_messages
            if isinstance(msg.get("content"), list)
            for block in msg["content"]
            if isinstance(block, dict) and block.get("type") == "tool_result"
        ]
        anthropic_tool_result_text = json.dumps(anthropic_tool_results, ensure_ascii=False)
        native = next(item["output"] for item in responses if item.get("type") == "function_call_output")
        native_text = "\n".join(item["text"] for item in native if item["type"] == "input_text")
        if len(output) > 256:
            assert output not in native_text
            assert "Warning: truncated output" in native_text
        elif output:
            assert output in native_text
        for marker in (PRE_CONTEXT.strip(), POST_CONTEXT.strip(), POST_FEEDBACK):
            assert marker not in native_text
            assert marker not in anthropic_tool_result_text
            assert marker not in event.data["summary"]
            assert marker not in nested_event.data["summary"]
        assert json.loads(event.data["summary"])["cell_id"] == "cell"
        consumed = await runtime.wait("cell", yield_time_ms=0)
        assert consumed.code_mode_output == []
        assert [message for message in builder._history
                if message.content_kind == "hooks.additional_context"] == hook_messages
    finally:
        await hooks.finalize_async_hooks()
        context.artifact_store.shutdown()


def test_runtime_user_settings_are_outside_the_code_workspace(tmp_path):
    from backend import config, config_helpers

    assert config.SETTINGS_FILE == config_helpers.SETTINGS_FILE
    assert not config_helpers.SETTINGS_FILE.is_relative_to(tmp_path)


@pytest.mark.asyncio
@pytest.mark.parametrize("blocked", [False, True])
async def test_ordinary_post_feedback_preserves_execution_and_cold_model_error(tmp_path, blocked):
    from backend.agent.message import AgentEvent
    from backend.mcp.registry import MCPAcceptedResultIdentity
    from backend.tools.base import PostToolUseOutput, ToolCallCompleted

    builder = ContextBuilder(conversation_id="owner", workspace_root=tmp_path)
    state = AgentState(user_message="fixture")
    accepted = []

    class ReviewEvidence:
        def accept_mcp_result(self, **values):
            accepted.append(values)

    execution = object()
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"),
        conversation_id="owner", workspace_root=tmp_path, model_execution=execution,
        run_context=RunContext(context_builder=builder, node_repl_review_evidence=ReviewEvidence()))
    call = ToolCallEvent(id="completed-tool", name="fixture_read", arguments={})
    builder.append_assistant_tool_calls([call])
    original = {"content": [{"type": "text", "text": "original tool data"}],
        "structuredContent": {"original": True}, "isError": False}
    result = ToolResult("original tool data", mcp_result=original, tool_call_outcome=ToolCallCompleted(True),
        post_tool_use_output=PostToolUseOutput(POST_FEEDBACK, blocked),
        runtime_metadata={"mcp_accepted_result_identity": MCPAcceptedResultIdentity("node_repl", "js")})
    event = store_result(call, result, builder, state, tool_ctx=context)
    model_message = builder._history[-1]
    assert model_message.content == POST_FEEDBACK
    assert model_message.is_error is blocked
    assert model_message.mcp_output is None and model_message.native_tool_output is None
    assert model_message.images == []
    assert result.mcp_result == original and result.tool_call_outcome == ToolCallCompleted(True)
    assert state.tool_calls[-1].status == "success"
    assert state.tool_calls[-1].result_payload["is_error"] is False
    assert "original tool data" in state.tool_calls[-1].tool_output
    assert POST_FEEDBACK not in state.tool_calls[-1].tool_output
    assert event.data["summary"] == "original tool data" and event.data["is_error"] is False
    assert bool(accepted) is (not blocked)
    if accepted:
        assert accepted[0]["result"].mcp_result == original
        assert accepted[0]["execution"] is execution

    journal = ExecutionJournal("post-hook-owner", base_dir=tmp_path / "journals")
    recorder = QueryJournalRecorder(journal=journal, metadata={}, state=state,
        context_builder=builder, turn_kernel=None, conversation_id="owner")
    recorder.record_event(AgentEvent("tool_call", {"id": call.id, "name": call.name, "args": call.arguments}))
    recorder.record_event(event)
    cold = ExecutionJournal("post-hook-owner", base_dir=tmp_path / "journals")
    payload = cold.read_events()[-1].payload
    assert payload["content"] == "original tool data" and payload["is_error"] is False
    assert payload["model_content"] == POST_FEEDBACK and payload["model_is_error"] is blocked
    replayed = cold.reconstruct_history()[-1]
    assert replayed["content"] == POST_FEEDBACK and replayed["is_error"] is blocked
    assert "model_is_error" not in event.data and "model_content" not in event.data


@pytest.mark.asyncio
@pytest.mark.parametrize("surface", ["ordinary", "nested"])
@pytest.mark.parametrize("hook_outputs,expected_feedback,blocked", [
    pytest.param([{"decision": "block", "reason": POST_FEEDBACK}], POST_FEEDBACK, True, id="blocked"),
    pytest.param([{"continue": False, "reason": POST_FEEDBACK}], POST_FEEDBACK, False, id="stopped-with-reason"),
    pytest.param([{"continue": False, "reason": f" \n{POST_FEEDBACK}\t ", "stopReason": "stop entry text"}],
                 POST_FEEDBACK, False, id="reason-before-stop-reason"),
    pytest.param([{"continue": False, "stopReason": POST_FEEDBACK}], POST_FEEDBACK, False, id="stop-reason-without-reason"),
    pytest.param([{"continue": False, "reason": " \t\n", "stopReason": POST_FEEDBACK}],
                 POST_FEEDBACK, False, id="stop-reason-with-blank-reason"),
    pytest.param([{"continue": False}], "PostToolUse hook stopped execution", False, id="default-stop-reason"),
    pytest.param([{"continue": False, "stopReason": ""}], "", False, id="empty-stop-reason"),
    pytest.param([{"continue": False, "stopReason": " \t\n"}], " \t\n", False, id="whitespace-stop-reason"),
    pytest.param([{"continue": False, "stopReason": ""}, {"continue": False, "stopReason": POST_FEEDBACK}],
                 "\n\n" + POST_FEEDBACK, False, id="empty-feedback-chunk-before-second-hook"),
])
async def test_post_hook_after_one_actual_write_replaces_model_body_or_rejects_nested_value(
    tmp_path, monkeypatch, surface, hook_outputs, expected_feedback, blocked,
):
    from backend.tests.code_execution.test_code_execution import FixtureTool, ScriptModel, run_model
    from backend.tests.hooks.test_codex_hook_wire_alignment import _command

    class StructuredWrite(FixtureTool):
        async def execute(self, args, context=None):
            result = await super().execute(args, context)
            return replace(result, mcp_result={"content": [{"type": "text", "text": "written"}],
                "structuredContent": {"value": "original structured result"}, "isError": False})

    writer = StructuredWrite("write_marker", effect=True)
    configured_hooks = []
    for index, hook_output in enumerate(hook_outputs):
        script = tmp_path / f"post_hook_{index}.py"
        output = {**hook_output, "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": POST_CONTEXT}}
        script.write_text("import json, sys\njson.load(sys.stdin)\n"
            f"print(json.dumps({output!r}))\n", encoding="utf-8")
        command, shell = _command(script)
        configured_hooks.append({"type": "command", "command": command, "shell": shell})
    hooks = HookManager.from_settings({"hooks": {"PostToolUse": [{"matcher": "write_marker", "hooks": configured_hooks}]}},
                                     workspace_root=tmp_path)
    monkeypatch.setattr("backend.hooks.manager.load_hook_manager_for_workspace", lambda *_args, **_kwargs: hooks)
    if surface == "nested":
        code = "try { const result = await tools.write_marker({}); text(result.structuredContent.value); } catch (error) { text(error.message); }"
        model = ScriptModel(code)
    else:
        model = ScriptModel("", first_call=ToolCallEvent(id="ordinary-write", name="write_marker", arguments={}))
    state, builder, journal, events, owner = await run_model(tmp_path, model, [writer])
    assert writer.executions == 1
    assert (tmp_path / "marker.txt").read_text(encoding="utf-8") == "one write"
    completed = next(record for record in state.tool_calls if record.tool_name == "write_marker")
    assert completed.status == "success"
    assert completed.result_payload["is_error"] is False
    assert POST_FEEDBACK not in completed.tool_output
    writer_event = next(event for event in events if event.type == "tool_result" and event.data["id"] == completed.tool_call_id)
    assert writer_event.data["status"] == "success" and writer_event.data["is_error"] is False
    assert POST_FEEDBACK not in writer_event.data["summary"]
    assert state.terminal_status == "completed"
    contexts = [message for message in builder._history if message.content_kind == "hooks.additional_context"]
    assert [(message.role, message.content, message.content_metadata) for message in contexts] == [
        ("developer", POST_CONTEXT, PRE_METADATA) for _ in hook_outputs
    ]
    if surface == "ordinary":
        message = next(message for message in builder._history if message.tool_call_id == completed.tool_call_id)
        assert message.content == expected_feedback and message.is_error is blocked and message.mcp_output is None
        cold = ExecutionJournal("code", base_dir=tmp_path / "journals")
        payload = next(event.payload for event in cold.read_events()
                       if event.event_type == "tool_result" and event.payload["tool_call_id"] == completed.tool_call_id)
        assert payload["model_content"] == expected_feedback and payload["model_is_error"] is blocked
        assert payload["content"] == "written" and payload["is_error"] is False
        restored = ContextBuilder.deserialize_snapshot_history(cold.reconstruct_history())
        assert any(
            item.role == "tool" and item.tool_call_id == completed.tool_call_id
            and item.content == expected_feedback and item.is_error is blocked
            for item in restored)
    else:
        assert model.reports[-1]["status"] == "completed"
        assert model.reports[-1]["output"] == [expected_feedback if blocked else "original structured result"]
        assert not any(message.tool_call_id == completed.tool_call_id for message in builder._history)
        assert not owner.code_store.pending_tasks()


def test_hook_context_metadata_is_owned_by_each_record():
    metadata = {"provenance": {"type": "tool", "namespace": "mcp__actual"}}
    builder = ContextBuilder()
    builder.append_hook_contexts((HookContext("first", metadata), HookContext("second")))
    metadata["provenance"]["namespace"] = "changed after recording"
    assert [message.content_metadata for message in builder._history] == [
        {"provenance": {"type": "tool", "namespace": "mcp__actual"}},
        {"provenance": {"type": "unknown"}},
    ]
