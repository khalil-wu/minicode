from __future__ import annotations

import asyncio
import copy
import json
import shlex
import sys
from pathlib import Path

import pytest

from backend.agent.execution_journal import ExecutionJournal
from backend.agent.context import ContextBuilder
from backend.hooks.manager import HookManager
from backend.hooks.models import HookEvent
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent, UsageInfo
from backend.tests.tools.test_committed_tool_scheduling import WorkTool, committed, run_case


def make_hooks(tmp_path: Path, *, post_async: bool = False, hold_post: bool = False) -> HookManager:
    script = tmp_path / "observer.py"
    script.write_text(
        "import json, pathlib, sys, time\n"
        "root = pathlib.Path(__file__).parent\n"
        "item = json.load(sys.stdin)\n"
        "with (root / 'hook-inputs.jsonl').open('a', encoding='utf-8') as log:\n"
        "    log.write(json.dumps(item) + '\\n')\n"
        f"if item['hook_event_name'] == 'PostModelRequest' and {hold_post!r}:\n"
        "    (root / 'post-started').touch()\n"
        "    while not (root / 'release-post').exists(): time.sleep(.01)\n"
        "print(json.dumps({'continue': False, 'systemMessage': 'observer-must-not-control'}))\n",
        encoding="utf-8",
    )
    if sys.platform == "win32":
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
        command, shell = f"& {quote(sys.executable)} {quote(script)}", "powershell"
    else:
        command, shell = f"{shlex.quote(sys.executable)} {shlex.quote(str(script))}", "bash"
    pre = {"type": "command", "command": command, "shell": shell}
    post = {**pre, "async": post_async}
    return HookManager.from_settings({"hooks": {
        "PreModelRequest": [{"matcher": "ignored", "hooks": [pre]}],
        "PostModelRequest": [{"matcher": "ignored", "hooks": [post]}],
    }}, workspace_root=tmp_path)


async def wait_path(path: Path) -> None:
    async with asyncio.timeout(5):
        while not path.exists():
            await asyncio.sleep(.01)


def inputs(tmp_path: Path) -> list[dict]:
    return [json.loads(line) for line in (tmp_path / "hook-inputs.jsonl").read_text(encoding="utf-8").splitlines()]


@pytest.mark.asyncio
async def test_retry_reports_each_attempt_and_observer_output_cannot_veto(tmp_path):
    hooks = make_hooks(tmp_path)

    class Provider(LLMAdapter):
        calls = 0

        async def stream_chat(self, messages, tools=None):
            self.calls += 1
            assert "observer-must-not-control" not in str(messages)
            if self.calls == 1:
                yield StreamEvent(type=StreamEventType.ERROR, content="server temporarily unavailable",
                                  raw={"provider_error_type": "server", "status_code": 500})
            else:
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Finished", phase="final_answer")
                yield StreamEvent(type=StreamEventType.DONE, usage=UsageInfo(input_tokens=42, output_tokens=3,
                                  cache_read_input_tokens=7, reasoning_output_tokens=1))

        async def simple_chat(self, messages):
            return ""

    provider = Provider()
    state, _, _ = await run_case(tmp_path, provider, [], hooks=hooks)
    await hooks.drain_async_hooks()
    recorded = inputs(tmp_path)
    assert provider.calls == 2 and state.terminal_status == "completed"
    assert [entry["hook_event_name"] for entry in recorded] == [
        "PreModelRequest", "PostModelRequest", "PreModelRequest", "PostModelRequest"]
    assert recorded[1]["status"] == "failed" and recorded[1]["error"] and recorded[1]["token_usage"] is None
    assert recorded[3]["status"] == "completed" and recorded[3]["error"] is None
    assert recorded[3]["token_usage"] == {"input_tokens": 42, "cached_input_tokens": 7,
        "cache_write_input_tokens": 0, "output_tokens": 3, "reasoning_output_tokens": 1, "total_tokens": 45}
    assert set(recorded[0]) == {"session_id", "turn_id", "cwd", "transcript_path", "model", "hook_event_name"}


@pytest.mark.asyncio
@pytest.mark.parametrize("post_async", [False, True])
async def test_post_hook_orders_real_tool_dispatch(tmp_path, post_async):
    hooks = make_hooks(tmp_path, post_async=post_async, hold_post=True)
    tool = WorkTool("observe_tool")
    stream_ready, finish_stream = asyncio.Event(), asyncio.Event()

    class Provider(LLMAdapter):
        calls = 0

        async def stream_chat(self, messages, tools=None):
            self.calls += 1
            if self.calls == 1:
                stream_ready.set()
                yield committed(tool.name, "call")
                await finish_stream.wait()
                yield StreamEvent(type=StreamEventType.TOOL_CALL,
                                  tool_calls=[ToolCallEvent(id="call", name=tool.name, arguments={})])
                yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls")
            else:
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Finished", phase="final_answer")
                yield StreamEvent(type=StreamEventType.DONE)

        async def simple_chat(self, messages):
            return ""

    running = asyncio.create_task(run_case(tmp_path, Provider(), [tool], hooks=hooks))
    await asyncio.wait_for(stream_ready.wait(), 5)
    if post_async:
        await asyncio.wait_for(tool.started.wait(), 5)
    else:
        await asyncio.sleep(.1)
        assert not tool.started.is_set()
    finish_stream.set()
    await wait_path(tmp_path / "post-started")
    if not post_async:
        assert not tool.started.is_set()
    (tmp_path / "release-post").touch()
    state, _, _ = await running
    await hooks.drain_async_hooks()
    assert state.terminal_status == "completed" and tool.executions == 1


@pytest.mark.asyncio
async def test_cancel_during_post_preserves_unexecuted_call_and_completed_usage(tmp_path):
    hooks = make_hooks(tmp_path, hold_post=True)
    tool = WorkTool("never_dispatch")
    cancel = asyncio.Event()

    class Provider(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            call = ToolCallEvent(id="cancelled-call", name=tool.name, arguments={"input": "do not execute"},
                                 native_type="custom_tool_call", native_name=tool.name)
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[call],
                              tool_calls_final=False, tool_calls_committed=True,
                              provider_items=[{"type": "custom_tool_call", "call_id": call.id,
                                               "name": tool.name, "input": "do not execute"}])
            yield StreamEvent(type=StreamEventType.TOOL_CALL,
                              tool_calls=[call])
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls",
                              usage=UsageInfo(input_tokens=42))

        async def simple_chat(self, messages):
            return ""

    running = asyncio.create_task(run_case(tmp_path, Provider(), [tool], cancel_event=cancel, hooks=hooks))
    await wait_path(tmp_path / "post-started")
    cancel.set()
    state, ctx, events = await running
    assert state.terminal_status == "cancelled" and tool.executions == 0
    assert any(message.tool_call_id == "cancelled-call" and "aborted before dispatch" in message.content
               for message in ctx._history if message.role == "tool")
    assert any(event.type == "tool_result" and event.data.get("id") == "cancelled-call"
               and event.data.get("status") == "cancelled" for event in events)
    history = ExecutionJournal("schedule-test", base_dir=tmp_path / "journals").reconstruct_history()
    assistant = next(item for item in history if item.get("tool_calls"))
    assert assistant["tool_calls"][0]["arguments"] == {"input": "do not execute"}
    assert assistant["tool_calls"][0]["native_type"] == "custom_tool_call"
    assert any(item.get("tool_call_id") == "cancelled-call" and "aborted before dispatch" in item["content"]
               and item["is_error"] is True for item in history if item.get("role") == "tool")
    restored = ContextBuilder()
    restored.load_snapshot({"history": history})
    assert any(message.tool_call_id == "cancelled-call" and message.is_error
               for message in restored._history if message.role == "tool")
    assert inputs(tmp_path)[1]["status"] == "completed"
    assert inputs(tmp_path)[1]["token_usage"]["total_tokens"] == 42
    (tmp_path / "release-post").touch()
    await hooks.drain_async_hooks()


@pytest.mark.asyncio
async def test_cancel_during_stream_retains_deferred_call_and_observer(tmp_path):
    hooks = make_hooks(tmp_path)
    tool = WorkTool("cancel_before_response")
    cancel, emitted = asyncio.Event(), asyncio.Event()

    class Provider(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            yield committed(tool.name, "stream-call")
            emitted.set()
            await asyncio.Event().wait()

        async def simple_chat(self, messages):
            return ""

    running = asyncio.create_task(run_case(tmp_path, Provider(), [tool], cancel_event=cancel, hooks=hooks))
    await asyncio.wait_for(emitted.wait(), 5)
    cancel.set()
    state, ctx, events = await running
    await hooks.drain_async_hooks()
    assert state.terminal_status == "cancelled" and tool.executions == 0
    assert inputs(tmp_path)[1]["status"] == "cancelled"
    assert any(message.tool_call_id == "stream-call" and "aborted before dispatch" in message.content
               for message in ctx._history if message.role == "tool")
    assert any(event.type == "tool_result" and event.data.get("id") == "stream-call"
               and event.data.get("status") == "cancelled" for event in events)


@pytest.mark.asyncio
async def test_cancelled_provider_emits_cancelled_observer(tmp_path):
    hooks = make_hooks(tmp_path)
    cancel, started = asyncio.Event(), asyncio.Event()

    class Provider(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            started.set()
            await asyncio.Event().wait()
            yield StreamEvent(type=StreamEventType.DONE)

        async def simple_chat(self, messages):
            return ""

    running = asyncio.create_task(run_case(tmp_path, Provider(), [], cancel_event=cancel, hooks=hooks))
    await asyncio.wait_for(started.wait(), 5)
    cancel.set()
    state, _, _ = await running
    await hooks.drain_async_hooks()
    assert state.terminal_status == "cancelled"
    assert inputs(tmp_path)[1]["status"] == "cancelled" and inputs(tmp_path)[1]["token_usage"] is None


@pytest.mark.asyncio
async def test_memory_consolidation_runs_policy_observers_and_stop_but_not_user_hooks(tmp_path):
    hooks = make_hooks(tmp_path)
    for event in (HookEvent.PRE_MODEL_REQUEST, HookEvent.POST_MODEL_REQUEST):
        managed = copy.copy(hooks.hooks[event][0])
        managed.entry_id += "-policy"
        managed.source = "policy"
        hooks.hooks[event].append(managed)

    stop_script = tmp_path / "stop.py"
    stop_script.write_text(
        "import json, pathlib, sys\n"
        "data=json.load(sys.stdin)\n"
        "with (pathlib.Path(__file__).parents[1] / 'managed-stop').open('a') as out: out.write('called\\n')\n"
        "print(json.dumps({'decision':'block', 'reason':'managed rejection'}))\n",
        encoding="utf-8",
    )
    if sys.platform == "win32":
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
        command = f"& {quote(sys.executable)} {quote(stop_script)}"
    else:
        command = f"{shlex.quote(sys.executable)} {shlex.quote(str(stop_script))}"
    user_stop = copy.copy(hooks.hooks[HookEvent.PRE_MODEL_REQUEST][0])
    user_stop.entry_id = "user-stop"
    user_stop.command = command
    managed_stop = copy.copy(user_stop)
    managed_stop.entry_id = "policy-stop"
    managed_stop.source = "policy"
    hooks.hooks[HookEvent.STOP] = [user_stop, managed_stop]

    class Provider(LLMAdapter):
        calls = 0

        async def stream_chat(self, messages, tools=None):
            self.calls += 1
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Finished", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE)

        async def simple_chat(self, messages):
            return ""

    provider = Provider()
    state, _, events = await run_case(tmp_path, provider, [], hooks=hooks,
                                     metadata={"internal_session_source": "memory_consolidation"})
    await hooks.drain_async_hooks()
    assert provider.calls == 1 and state.terminal_status == "failed"
    assert [item["hook_event_name"] for item in inputs(tmp_path)] == ["PreModelRequest", "PostModelRequest"]
    assert (tmp_path / "managed-stop").read_text().splitlines() == ["called"]
    assert any(event.type == "error" and "rejected by a Stop hook" in event.data["message"] for event in events)


@pytest.mark.asyncio
async def test_sync_model_request_hook_failures_emit_feedback_without_blocking_or_leaking_context(tmp_path):
    script = tmp_path / "failing_observer.py"
    script.write_text(
        "import json, pathlib, sys\n"
        "root = pathlib.Path(__file__).parent\n"
        "item = json.load(sys.stdin)\n"
        "seq_file = root / 'seq.txt'\n"
        "count = int(seq_file.read_text(encoding='utf-8')) if seq_file.exists() else 0\n"
        "count += 1\n"
        "seq_file.write_text(str(count), encoding='utf-8')\n"
        "marker = f\"{item['hook_event_name']}-STDERR-{count}\"\n"
        "if count <= 2:\n"
        "    print(json.dumps({'continue': False, 'systemMessage': 'observer-must-not-control', 'additionalContext': 'must-not-inject'}))\n"
        "    sys.stderr.write(marker + '\\n')\n"
        "    sys.exit(1)\n"
        "print('{}')\n"
        "sys.exit(0)\n",
        encoding="utf-8",
    )
    if sys.platform == "win32":
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
        command, shell = f"& {quote(sys.executable)} {quote(script)}", "powershell"
    else:
        command, shell = f"{shlex.quote(sys.executable)} {shlex.quote(str(script))}", "bash"

    sync_hook = {"type": "command", "command": command, "shell": shell}
    hooks = HookManager.from_settings({"hooks": {
        "PreModelRequest": [{"matcher": "", "hooks": [sync_hook]}],
        "PostModelRequest": [{"matcher": "", "hooks": [sync_hook]}],
    }}, workspace_root=tmp_path)

    tool = WorkTool("sync_observe_tool")
    seen_messages: list[str] = []

    class Provider(LLMAdapter):
        calls = 0

        async def stream_chat(self, messages, tools=None):
            self.calls += 1
            seen_messages.append(str(messages))
            assert "observer-must-not-control" not in str(messages)
            assert "must-not-inject" not in str(messages)
            if self.calls == 1:
                yield committed(tool.name, "call-1")
                await asyncio.sleep(.05)
                assert not tool.started.is_set()
                yield StreamEvent(type=StreamEventType.TOOL_CALL,
                                  tool_calls=[ToolCallEvent(id="call-1", name=tool.name, arguments={})])
                yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls")
            else:
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Final answer", phase="final_answer")
                yield StreamEvent(type=StreamEventType.DONE)

        async def simple_chat(self, messages):
            return ""

    provider = Provider()
    state, _, events = await run_case(tmp_path, provider, [tool], hooks=hooks)
    await hooks.drain_async_hooks()

    assert provider.calls == 2
    assert state.terminal_status == "completed"
    assert tool.executions == 1
    assert len(seen_messages) == 2

    hook_items = [
        event.data for event in events
        if event.type == "agent.item" and event.data.get("kind") == "hook_response"
    ]
    assert len(hook_items) == 2
    assert [item.get("status") for item in hook_items] == ["failed", "failed"]
    assert all(item.get("default_collapsed") is False for item in hook_items)
    assert "PreModelRequest-STDERR-1" in hook_items[0]["content"]
    assert "PostModelRequest-STDERR-2" in hook_items[1]["content"]
    # Order check: Pre failure before Post failure, and Post failure before tool completion result.
    idx_post = events.index(next(ev for ev in events if ev.type == "agent.item" and "PostModelRequest-STDERR-2" in str(ev.data.get("content"))))
    idx_tool = events.index(next(ev for ev in events if ev.type == "tool_result" and ev.data.get("id") == "call-1"))
    assert idx_post < idx_tool


@pytest.mark.asyncio
async def test_async_post_model_request_hook_does_not_emit_duplicate_sync_feedback(tmp_path):
    script = tmp_path / "async_failing_post.py"
    script.write_text(
        "import pathlib, sys\n"
        "(pathlib.Path(__file__).parents[1] / 'async-ran').touch()\n"
        "sys.stderr.write('async-post-stderr-only\\n')\n"
        "sys.exit(1)\n",
        encoding="utf-8",
    )
    if sys.platform == "win32":
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
        command, shell = f"& {quote(sys.executable)} {quote(script)}", "powershell"
    else:
        command, shell = f"{shlex.quote(sys.executable)} {shlex.quote(str(script))}", "bash"

    hooks = HookManager.from_settings({"hooks": {
        "PostModelRequest": [{"matcher": "", "hooks": [{"type": "command", "command": command, "shell": shell, "async": True}]}],
    }}, workspace_root=tmp_path)

    class Provider(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Done", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE)

        async def simple_chat(self, messages):
            return ""

    state, _, events = await run_case(tmp_path, Provider(), [], hooks=hooks)
    await wait_path(tmp_path / "async-ran")
    await hooks.drain_async_hooks()

    assert state.terminal_status == "completed"
    sync_hook_items = [
        event.data for event in events
        if event.type == "agent.item" and event.data.get("kind") == "hook_response"
    ]
    assert sync_hook_items == []


@pytest.mark.asyncio
async def test_cancel_during_sync_post_delivers_late_failure_feedback_once_via_emit_event(tmp_path):
    script = tmp_path / "stop_post_observer.py"
    script.write_text(
        "import json, pathlib, sys, time\n"
        "root = pathlib.Path(__file__).parent\n"
        "item = json.load(sys.stdin)\n"
        "with (root / 'hook-inputs.jsonl').open('a', encoding='utf-8') as log:\n"
        "    log.write(json.dumps(item) + '\\n')\n"
        "event = item['hook_event_name']\n"
        "if event == 'PostModelRequest':\n"
        "    (root / 'post-started').touch()\n"
        "    while not (root / 'release-post').exists():\n"
        "        time.sleep(0.01)\n"
        "print(json.dumps({'continue': False, 'systemMessage': 'observer-must-not-control'}))\n"
        "sys.stderr.write(f'LATE-STDERR-{event}\\n')\n"
        "sys.exit(1)\n",
        encoding="utf-8",
    )
    if sys.platform == "win32":
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
        command, shell = f"& {quote(sys.executable)} {quote(script)}", "powershell"
    else:
        command, shell = f"{shlex.quote(sys.executable)} {shlex.quote(str(script))}", "bash"

    sync_hook = {"type": "command", "command": command, "shell": shell}
    hooks = HookManager.from_settings({"hooks": {
        "PreModelRequest": [{"matcher": "", "hooks": [sync_hook]}],
        "PostModelRequest": [{"matcher": "", "hooks": [sync_hook]}],
    }}, workspace_root=tmp_path)

    from backend.agent.execution_journal import ExecutionJournal as Journal
    from backend.agent.loop_session import AgentLoopSessionContext
    from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
    from backend.agent.run_context import RunContext
    from backend.agent.runtime import AgentRuntime
    from backend.agent.state import AgentState
    from backend.artifact.store import ArtifactStore
    from backend.config import AgentSettings, TokenBudget, permission_settings_from_config
    from backend.permissions.checker import PermissionChecker
    from backend.tools.registry import ToolRegistry

    tool = WorkTool("deferred_after_stop")
    cancel = asyncio.Event()
    late_emitted: list[tuple[str, dict]] = []

    async def capture_emit(event_type: str, data: dict) -> None:
        late_emitted.append((event_type, dict(data)))

    class Provider(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            call = ToolCallEvent(id="cancel-post-call", name=tool.name, arguments={})
            yield committed(tool.name, "cancel-post-call")
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[call])
            yield StreamEvent(
                type=StreamEventType.DONE,
                finish_reason="tool_calls",
                usage=UsageInfo(input_tokens=45),
            )

        async def simple_chat(self, messages):
            return ""

    async def _run_with_emit():
        registry = ToolRegistry()
        registry.register(tool)
        budget = TokenBudget(total=32768, response_reserve=4096)
        ctx = ContextBuilder(token_budget=budget, llm=Provider(), conversation_id="conv_stop_post", workspace_root=tmp_path)
        settings = AgentSettings(max_iterations=4, max_turn_seconds=15, stream_max_attempts=1, turn_error_budget=2)
        checker = PermissionChecker(permission_settings_from_config({}), tmp_path)
        session = AgentSession(
            llm=Provider(),
            tool_registry=registry,
            artifact_store=ArtifactStore(storage_dir=str(tmp_path / "artifacts")),
            permission_checker=checker,
            agent_settings=settings,
            token_budget=budget,
            context_builder=ctx,
        )
        runtime = AgentRuntime(enable_lease_heartbeat=False)
        state = AgentState(user_message="Run deferred tool", conversation_id="conv_stop_post", workspace_root=tmp_path)
        events = []
        try:
            async with asyncio.timeout(10):
                async for event in QueryEngine().submit(QuerySubmission(
                    user_message=state.user_message,
                    session=session,
                    state=state,
                    runtime=AgentLoopSessionContext(
                        workspace_root=tmp_path,
                        session_id="stop-post-test",
                        permission_context=checker.build_context(mode="bypass"),
                        cancel_event=cancel,
                        emit_event=capture_emit,
                        run_context=RunContext(
                            agent_runtime=runtime,
                            hook_manager=hooks,
                            execution_journal=Journal("stop-post-test", base_dir=tmp_path / "journals"),
                        ),
                    ),
                )):
                    events.append(event)
        except asyncio.CancelledError:
            if not cancel.is_set():
                raise
        finally:
            runtime.close(release_lease=True)
        return state, events

    running = asyncio.create_task(_run_with_emit())
    await wait_path(tmp_path / "post-started")
    cancel.set()
    state, events = await running

    assert state.terminal_status == "cancelled"
    assert tool.executions == 0
    assert hooks.pending_async_hooks == 1
    assert inputs(tmp_path)[1]["status"] == "completed"
    assert inputs(tmp_path)[1]["token_usage"]["total_tokens"] == 45
    assert any(
        ev.type == "agent.item" and ev.data.get("kind") == "hook_response" and "LATE-STDERR-PreModelRequest" in ev.data.get("content", "")
        for ev in events
    )
    assert not any(
        ev.type == "agent.item" and "LATE-STDERR-PostModelRequest" in str(ev.data)
        for ev in events
    )

    (tmp_path / "release-post").touch()
    await hooks.drain_async_hooks()
    assert hooks.pending_async_hooks == 0

    late_hooks = [
        payload for event_type, payload in late_emitted
        if event_type == "agent.item" and payload.get("kind") == "hook_response"
    ]
    assert len(late_hooks) == 1
    assert late_hooks[0]["status"] == "failed"
    assert late_hooks[0]["default_collapsed"] is False
    assert late_hooks[0]["source"] == "hook"
    assert late_hooks[0]["role"] == "runtime"
    assert "LATE-STDERR-PostModelRequest" in late_hooks[0]["content"]


def test_append_process_block_persists_late_hook_feedback_idempotently_to_original_message(tmp_path):
    from backend.agent.turn_state import AgentTurnState
    from backend.conversations.repository import ConversationRepository

    repo_dir = tmp_path / "conversations"
    repo = ConversationRepository(base_dir=repo_dir)
    turn_state = AgentTurnState(now_ms=lambda: 1_700_000_000_000)
    pre_block = turn_state.record_process_item({
        "id": "hook_sync_pre_1",
        "kind": "hook_response",
        "content": "pre-stderr",
        "role": "runtime",
        "source": "hook",
        "status": "failed",
        "title": "PreModelRequest hook",
        "summary": "Hook exited 1",
        "visibility": "timeline",
        "default_collapsed": False,
    })
    assert pre_block is not None

    repo.create_conversation(
        conversation_id="conv_late_persist",
        transcript=[
            {"id": "user-2", "role": "user", "content": "trigger stop"},
            {
                "id": "assistant-2",
                "turn_id": "run-2",
                "role": "assistant",
                "content": "",
                "terminal_status": "cancelled",
                "tool_calls": [{"id": "call-2", "name": "read_file", "status": "cancelled", "arguments": {"path": "a.txt"}}],
                "blocks": [
                    pre_block,
                    {"type": "tool_call", "record": {"id": "call-2", "name": "read_file", "status": "cancelled", "arguments": {"path": "a.txt"}}},
                ],
            },
            {"id": "user-3", "role": "user", "content": "follow-up"},
            {"id": "assistant-3", "turn_id": "run-3", "role": "assistant", "content": "Follow-up ok", "terminal_status": "completed"},
        ],
    )

    late_block = turn_state.record_process_item({
        "id": "hook_sync_post_2",
        "kind": "hook_response",
        "content": "OWNED_HOOK_DIAGNOSTIC_stop_post_PostModelRequest",
        "role": "runtime",
        "source": "hook",
        "status": "failed",
        "title": "PostModelRequest hook",
        "summary": "Hook exited 1",
        "visibility": "timeline",
        "default_collapsed": False,
    })
    assert late_block is not None

    assert repo.append_process_block("conv_late_persist", message_id="assistant-2", process_block=late_block) is True
    assert repo.append_process_block("conv_late_persist", message_id="assistant-2", process_block=late_block) is True
    assert repo.append_process_block("conv_late_persist", message_id="missing-msg", process_block=late_block) is False

    reloaded = ConversationRepository(base_dir=repo_dir).get_conversation("conv_late_persist")
    assert reloaded is not None
    assistant_2 = next(msg for msg in reloaded.transcript if msg["id"] == "assistant-2")
    assistant_3 = next(msg for msg in reloaded.transcript if msg["id"] == "assistant-3")
    hook_blocks = [b for b in assistant_2.get("blocks", []) if b.get("itemKind") == "hook_response"]
    assert [b["id"] for b in hook_blocks] == ["hook_sync_pre_1", "hook_sync_post_2"]
    assert hook_blocks[1]["status"] == "failed"
    assert hook_blocks[1]["defaultCollapsed"] is False
    assert "OWNED_HOOK_DIAGNOSTIC_stop_post_PostModelRequest" in hook_blocks[1]["content"]
    assert assistant_2["terminal_status"] == "cancelled"
    assert assistant_2["tool_calls"][0]["status"] == "cancelled"
    assert assistant_3["terminal_status"] == "completed"
    assert "hook_response" not in str(assistant_3)


@pytest.mark.asyncio
async def test_cancel_during_sync_post_preserves_settled_usage_and_unreported_cancel_omits_zero(tmp_path):
    from backend.agent.execution_journal import ExecutionJournal as Journal
    from backend.agent.loop_session import AgentLoopSessionContext
    from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
    from backend.agent.run_context import RunContext
    from backend.agent.runtime import AgentRuntime
    from backend.agent.state import AgentState
    from backend.agent.turn_state import AgentTurnState
    from backend.artifact.store import ArtifactStore
    from backend.config import AgentSettings, TokenBudget, permission_settings_from_config
    from backend.permissions.checker import PermissionChecker
    from backend.tools.registry import ToolRegistry

    async def _run_turn(provider: LLMAdapter, *, hooks: HookManager | None, cancel: asyncio.Event, tools: list[WorkTool], run_dir: Path):
        registry = ToolRegistry()
        for tool in tools:
            registry.register(tool)
        budget = TokenBudget(total=32768, response_reserve=4096)
        ctx = ContextBuilder(token_budget=budget, llm=provider, conversation_id="conv_cancel_usage", workspace_root=run_dir)
        settings = AgentSettings(max_iterations=4, max_turn_seconds=15, stream_max_attempts=1, turn_error_budget=2)
        checker = PermissionChecker(permission_settings_from_config({}), run_dir)
        session = AgentSession(
            llm=provider,
            tool_registry=registry,
            artifact_store=ArtifactStore(storage_dir=str(run_dir / "artifacts")),
            permission_checker=checker,
            agent_settings=settings,
            token_budget=budget,
            context_builder=ctx,
        )
        runtime = AgentRuntime(enable_lease_heartbeat=False)
        state = AgentState(user_message="run turn", conversation_id="conv_cancel_usage", workspace_root=run_dir)
        events = []
        turn_state = AgentTurnState(now_ms=lambda: 1000)
        try:
            async with asyncio.timeout(10):
                async for event in QueryEngine().submit(QuerySubmission(
                    user_message=state.user_message,
                    session=session,
                    state=state,
                    runtime=AgentLoopSessionContext(
                        workspace_root=run_dir,
                        session_id=f"usage-{run_dir.name}",
                        permission_context=checker.build_context(mode="bypass"),
                        cancel_event=cancel,
                        run_context=RunContext(
                            agent_runtime=runtime,
                            hook_manager=hooks,
                            execution_journal=Journal(f"usage-{run_dir.name}", base_dir=run_dir / "journals"),
                        ),
                    ),
                )):
                    events.append(event)
                    if event.type == "done":
                        turn_state.record_done(event.data)
        except asyncio.CancelledError:
            if not cancel.is_set():
                raise
        finally:
            runtime.close(release_lease=True)
        done_events = [event for event in events if event.type == "done"]
        assert len(done_events) == 1
        snapshot = turn_state.finalize(terminal_status=state.terminal_status or "completed")
        return state, done_events[0], snapshot

    # 1. Normal turn (42 / 3)
    class NormalProvider(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="normal ok", phase="final_answer")
            yield StreamEvent(
                type=StreamEventType.DONE,
                finish_reason="stop",
                usage=UsageInfo(input_tokens=42, output_tokens=3),
            )

        async def simple_chat(self, messages):
            return ""

    normal_dir = tmp_path / "normal"
    normal_dir.mkdir()
    normal_state, normal_done, normal_snapshot = await _run_turn(
        NormalProvider(), hooks=None, cancel=asyncio.Event(), tools=[], run_dir=normal_dir,
    )
    assert normal_state.terminal_status == "completed"
    assert normal_done.data["usage"]["input_tokens"] == 42
    assert normal_done.data["usage"]["output_tokens"] == 3
    assert normal_snapshot.usage["input_tokens"] == 42
    assert normal_snapshot.usage["output_tokens"] == 3

    # 2. Second turn cancelled during sync PostModelRequest after 42 / 3 was received & settled
    post_dir = tmp_path / "post_cancel"
    post_dir.mkdir()
    post_hooks = make_hooks(post_dir, hold_post=True)
    post_tool = WorkTool("post_usage_tool")
    post_cancel = asyncio.Event()

    class SettledBeforePostProvider(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            call = ToolCallEvent(id="post-usage-call", name=post_tool.name, arguments={})
            yield committed(post_tool.name, "post-usage-call")
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[call])
            yield StreamEvent(
                type=StreamEventType.DONE,
                finish_reason="tool_calls",
                usage=UsageInfo(input_tokens=42, output_tokens=3),
            )

        async def simple_chat(self, messages):
            return ""

    post_task = asyncio.create_task(_run_turn(
        SettledBeforePostProvider(), hooks=post_hooks, cancel=post_cancel, tools=[post_tool], run_dir=post_dir,
    ))
    await wait_path(post_dir / "post-started")
    post_cancel.set()
    try:
        cancel_state, cancel_done, cancel_snapshot = await post_task
    finally:
        (post_dir / "release-post").touch()

    assert cancel_state.terminal_status == "cancelled"
    assert cancel_done.data["status"] == "cancelled"
    assert cancel_done.data["usage"]["input_tokens"] == 42
    assert cancel_done.data["usage"]["output_tokens"] == 3
    assert cancel_snapshot.usage["input_tokens"] == 42
    assert cancel_snapshot.usage["output_tokens"] == 3

    # 3. Cancelled before provider reports any usage -> usage is empty dict (never synthetic zeros)
    unreported_dir = tmp_path / "unreported_cancel"
    unreported_dir.mkdir()
    started = asyncio.Event()
    unreported_cancel = asyncio.Event()

    class UnreportedProvider(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            started.set()
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="partial without usage")
            await asyncio.sleep(5)

        async def simple_chat(self, messages):
            return ""

    unreported_task = asyncio.create_task(_run_turn(
        UnreportedProvider(), hooks=None, cancel=unreported_cancel, tools=[], run_dir=unreported_dir,
    ))
    await asyncio.wait_for(started.wait(), timeout=5)
    unreported_cancel.set()
    unreported_state, unreported_done, unreported_snapshot = await unreported_task
    assert unreported_state.terminal_status == "cancelled"
    assert unreported_done.data["usage"] == {}
    assert unreported_snapshot.usage == {}
