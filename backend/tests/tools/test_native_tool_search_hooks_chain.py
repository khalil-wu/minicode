from __future__ import annotations

import asyncio
from copy import deepcopy
import json
from pathlib import Path
import shlex
import sys

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import ExecutionJournal
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.message import AgentEvent
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.query_journal import QueryJournalRecorder
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.agent.tool_execution import run_tool, store_result
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, AgentSettings, LLMSettings, PermissionSettings, TokenBudget
from backend.hooks.manager import HookManager
from backend.hooks.models import HookTrustStatus
from backend.llm.base import StreamEventType, ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.provider_contracts import ModelDefinition
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.tests.code_execution.test_code_execution import ScriptModel
from backend.tests.tools.test_committed_tool_scheduling import WorkTool
from backend.tests.tools.test_tool_search_error_chain import search_context
from backend.tools.code_execution import ToolExecTool, ToolWaitTool
from backend.tools.tool_search import ToolSearchTool


def hooks_for(tmp_path: Path, *, block_post: bool = True) -> HookManager:
    script = tmp_path / "observe-hooks.py"
    script.write_text(
        "import json,pathlib,sys\n"
        "item=json.load(sys.stdin)\n"
        "with pathlib.Path(__file__).with_name('hook-inputs.jsonl').open('a') as stream:\n"
        " stream.write(json.dumps(item)+'\\n')\n"
        f"print(json.dumps({{'decision':'block','reason':'SEARCH_HOOK_SENTINEL'}} if {block_post!r} "
        "and item.get('hook_event_name', item.get('event'))=='PostToolUse' else {}))\n"
    )
    if sys.platform == "win32":
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
        command, shell = f"& {quote(sys.executable)} {quote(script)}", "powershell"
    else:
        command, shell = f"{shlex.quote(sys.executable)} {shlex.quote(str(script))}", "bash"
    handler = {"type": "command", "command": command, "shell": shell, "timeout": 5}
    manager = HookManager.from_settings({"hooks": {event: [{"matcher": ".*", "hooks": [handler]}]
        for event in ("PreToolUse", "PostToolUse", "PostToolUseFailure")}}, workspace_root=tmp_path)
    assert len(manager.snapshot.executable_entries) == 3
    assert all(entry.trust_status == HookTrustStatus.TRUSTED for entry in manager.snapshot.executable_entries)
    return manager


def hook_inputs(tmp_path):
    file = tmp_path / "hook-inputs.jsonl"
    return [json.loads(line) for line in file.read_text().splitlines()] if file.exists() else []


async def actual_responses_requests(tmp_path, histories):
    requests, errors = [], []
    async def receive(reader, writer):
        try:
            headers = await reader.readuntil(b"\r\n\r\n")
            length = next(int(line.split(b":", 1)[1]) for line in headers.split(b"\r\n")
                if line.lower().startswith(b"content-length:"))
            raw = await reader.readexactly(length)
            (tmp_path / f"request-{len(requests)}.body").write_bytes(raw)
            requests.append(json.loads(raw))
            event = {"type": "response.completed", "response": {"id": "fixture-response", "status": "completed",
                "output": [{"type": "message", "id": "fixture-message", "role": "assistant", "phase": "final_answer",
                    "content": [{"type": "output_text", "text": "Accepted", "annotations": []}]}], "output_text": "Accepted",
                "usage": {"input_tokens": 10, "output_tokens": 1}}}
            payload = ("data: " + json.dumps(event) + "\n\n").encode()
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: "
                + str(len(payload)).encode() + b"\r\n\r\n" + payload)
            await writer.drain()
        except Exception as exc:
            errors.append(repr(exc))
        finally:
            writer.close()
            await writer.wait_closed()
    server = await asyncio.start_server(receive, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    adapter = OpenAIAdapter(LLMSettings(provider="custom", api_key="local-fixture", model="local-fixture",
        base_url=f"http://127.0.0.1:{port}/v1", wire_api="responses", responses_websocket=False,
        supports_search_tool=True, max_tokens=128))
    try:
        for history in histories:
            events = [event async for event in adapter.stream_chat(history._history)]
            assert any(event.type == StreamEventType.DONE for event in events)
        assert not errors and len(requests) == len(histories)
        return requests
    finally:
        await adapter.aclose()
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["hit", "no-hit", "limit-error", "execution-error"])
async def test_native_search_dispatch_skips_function_hooks_and_keeps_wire_type_after_reload(tmp_path, case):
    registry, search, state, context, loaded_name = search_context(tmp_path)
    hooks = hooks_for(tmp_path)
    context.run_context = RunContext(hook_manager=hooks, context_builder=ContextBuilder())
    # Establish that the actual trusted synchronous hook process can run.
    ordinary = WorkTool("ordinary_control")
    registry.register(ordinary)
    control = await run_tool(ToolCallEvent("ordinary-control", ordinary.name, {}), registry, context)
    assert control.post_tool_use_output.feedback == "SEARCH_HOOK_SENTINEL"
    before = hook_inputs(tmp_path)
    assert [entry["hook_event_name"] for entry in before] == ["PreToolUse", "PostToolUse"]
    query = "zzzzunmatched" if case == "no-hit" else "inspect records"
    args = {"query": query, "limit": 0 if case == "limit-error" else 1}
    if case == "execution-error":
        class FailedSearch(ToolSearchTool):
            async def execute(self, args, context=None):
                raise RuntimeError("recoverable catalog failure")
        registry.unregister("tool_search")
        registry.register(FailedSearch(registry))
    call = ToolCallEvent(case, "tool_search", args, native_type="tool_search_call")
    builder = ContextBuilder()
    builder.append_user(state.user_message)
    builder.append_assistant_tool_calls([call])
    journal = ExecutionJournal(state.conversation_id, base_dir=tmp_path / "journals")
    journal.append("user_prompt", {"content": state.user_message})
    recorder = QueryJournalRecorder(journal=journal, metadata={}, state=state, context_builder=builder,
        turn_kernel=None, conversation_id=state.conversation_id)
    recorder.record_event(AgentEvent("tool_call", {"id": call.id, "name": call.name,
        "args": call.arguments, "native_type": call.native_type}))
    result = await run_tool(call, registry, context)
    event = store_result(call, result, builder, state, tool_ctx=context, tool_registry=registry)
    recorder.record_event(event)
    raw = builder.export_snapshot()
    (tmp_path / "snapshot.json").write_text(json.dumps(raw))
    cold = ContextBuilder()
    cold.load_snapshot(json.loads((tmp_path / "snapshot.json").read_text()))
    recovered = ExecutionJournal(state.conversation_id, base_dir=tmp_path / "journals").reconstruct_history()
    (tmp_path / "journal-history.json").write_text(json.dumps(recovered))
    replay = ContextBuilder()
    replay.load_snapshot({"history": json.loads((tmp_path / "journal-history.json").read_text())})
    requests = await actual_responses_requests(tmp_path, (builder, cold, replay))
    (tmp_path / "observations.json").write_text(json.dumps({"hooksBefore": before, "hooksAfter": hook_inputs(tmp_path),
        "call": call.__dict__, "wire": requests}, default=str))
    assert hook_inputs(tmp_path) == before
    assert result.post_tool_use_output is None
    expected = deepcopy(result.tool_search_output) if case == "hit" else []
    assert bool(expected) is (case == "hit")
    assert result.is_error is case.endswith("error")
    assert state.loaded_deferred_tools == ({loaded_name} if case == "hit" else set())
    for current in (builder, cold, replay):
        output = next(message for message in current._history if message.role == "tool")
        assert output.tool_search_output == expected
        assert output.is_error is case.endswith("error")
        assert "SEARCH_HOOK_SENTINEL" not in str(output.content)
    for request in requests:
        calls = [item for item in request["input"] if item.get("type") == "tool_search_call"]
        outputs = [item for item in request["input"] if item.get("type") == "tool_search_output"]
        assert len(calls) == 1 and calls[0]["call_id"] == case
        assert outputs == [{"type": "tool_search_output", "call_id": case, "status": "completed",
            "execution": "client", "tools": expected}]
        assert not any(item.get("type") == "function_call_output" for item in request["input"])
    assert state.tool_calls[-1].result_payload["tool_search_output"] == expected
    assert journal.read_events()[-1].payload["tool_search_output"] == expected


@pytest.mark.asyncio
async def test_same_named_function_search_and_ordinary_failure_keep_their_hooks(tmp_path):
    registry, _, _, context, _ = search_context(tmp_path)
    context.run_context = RunContext(hook_manager=hooks_for(tmp_path), context_builder=ContextBuilder())
    success = await run_tool(ToolCallEvent("function-search", "tool_search", {"query": "inspect"}), registry, context)
    failure = await run_tool(ToolCallEvent("function-error", "tool_search", {"query": "inspect", "limit": 0}), registry, context)
    assert success.post_tool_use_output.feedback == "SEARCH_HOOK_SENTINEL"
    assert failure.is_error
    assert [entry.get("hook_event_name", entry.get("event")) for entry in hook_inputs(tmp_path)] == [
        "PreToolUse", "PostToolUse", "PreToolUse", "post_tool_use_failure"]
    assert all(entry["tool_name"] == "tool_search" for entry in hook_inputs(tmp_path))


@pytest.mark.asyncio
async def test_real_code_mode_nested_function_search_retains_pre_and_post_hooks(tmp_path):
    registry, _, _, _, loaded_name = search_context(tmp_path)
    registry.register(ToolExecTool())
    registry.register(ToolWaitTool())
    hooks = hooks_for(tmp_path, block_post=False)
    model = ScriptModel('const found = await tools.tool_search({query:"inspect records"}); text(found.tools.length);')
    model._settings = LLMSettings(api_key="fixture", model="fixture", supports_search_tool=True)
    budget = TokenBudget(total=96000, response_reserve=4096)
    settings = AgentSettings(max_iterations=4, max_turn_seconds=15, code_mode_only=True, stream_max_attempts=0)
    info = ModelDefinition(provider="custom", id="fixture", name="Nested search", api="openai-responses",
        base_url="", supports_search_tool=True)
    state = AgentState(user_message="Search tools in a script", conversation_id="nested-search", workspace_root=tmp_path)
    model.receipt_state = state
    builder = ContextBuilder(llm=model, token_budget=budget, conversation_id=state.conversation_id, workspace_root=tmp_path)
    session = AgentSession(llm=model, tool_registry=registry, artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        owns_artifact_store=True, permission_checker=PermissionChecker(PermissionSettings(require_confirm=[], require_diff_review=[]), tmp_path),
        agent_settings=settings, token_budget=budget, context_builder=builder)
    runtime = AgentRuntime(enable_lease_heartbeat=False)
    context = RunContext(agent_runtime=runtime, hook_manager=hooks,
        execution_journal=ExecutionJournal("nested-search", base_dir=tmp_path / "journals"),
        model_execution=ModelExecutionSnapshot(config=AppConfig(llm=model._settings, agent=settings, token_budget=budget),
            llm=model, provider=info.provider, model=info.id, model_info=info))
    try:
        async with asyncio.timeout(15):
            events = [event async for event in QueryEngine().submit(QuerySubmission(user_message=state.user_message,
                session=session, state=state, runtime=AgentLoopSessionContext(session_id="nested-search", workspace_root=tmp_path,
                    permission_context=PermissionContext(mode="bypass"), run_context=context)))]
        assert state.terminal_status == "completed"
        inputs = [entry for entry in hook_inputs(tmp_path) if entry.get("tool_name") == "tool_search"]
        assert [entry["hook_event_name"] for entry in inputs] == ["PreToolUse", "PostToolUse"]
        assert inputs[0]["tool_input"] == {"query": "inspect records"}
        assert model.reports[-1]["output"] == ["1"]
        assert any(event.type == "tool_call" and event.data.get("name") == "tool_search"
            and event.data.get("call_source", {}).get("kind") == "code_mode" for event in events)
        assert not any(message.tool_search_output is not None for message in builder._history)
    finally:
        await session.aclose()
        runtime.close(release_lease=True)
