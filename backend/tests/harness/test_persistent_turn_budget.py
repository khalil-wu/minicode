"""Desktop 49173 persistent_mode::PersistentTurnBudgetState and sampling boundaries."""
import asyncio
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import hashlib
import json
from unittest.mock import AsyncMock

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.llm.model_runtime_definitions import _native_bundled_model_catalog
from backend.tests.app_server.test_app_server_model_admission_request_chain import _native_thread_endpoint
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness
from backend.tests.sandbox.test_native_exec_policy_chain import setup


START = datetime(2026, 12, 29, 1, 0, 0, tzinfo=timezone.utc)
START_MS = int(START.timestamp() * 1000)
SECTION = "persistent_turn_budget"
KIND = "persistent_mode.turn_budget"
REMOVAL = "The previous reasoning budget and deadline no longer apply."
BUDGET = {
    "instructions": "Keep going.\n检查",
    "deadline_template": "The task deadline is {{ deadline }}.",
    "budget_seconds": 86400,
    "refresh_interval_seconds": 43200,
}
FIRST = "<developer_instructions>Keep going.\n检查</developer_instructions>\n\nThe task deadline is 2026-12-30 01:00:00 UTC."
REFRESH = ("<developer_instructions>The task deadline is 2026-12-30 13:00:00 UTC. "
           "This replaces the previous task deadline.</developer_instructions>")


def _context(host, budget, effort="persistent", source="sdk", internal=None):
    messages = {"persistent_instructions": "Persistent"}
    if budget is not None:
        messages[SECTION] = budget
    info = replace(host.snapshot.model_info, extra={"model_messages": messages})
    execution = replace(host.snapshot, thinking_level=effort, model_info=info)
    return replace(host.context, model_execution=execution, run_context=replace(host.context.run_context,
        session_source=source, time_provider=AsyncMock(), turn_started_at_unix_ms=START_MS),
        metadata={"internal_session_source": internal})


def _blocks(messages):
    blocks = [m for m in messages if m.content_kind == KIND]
    assert all(m.role == "developer" and m.private_model_only and
               m.content_metadata == {"provenance": {"type": "harness", "hook": False}} for m in blocks)
    return [m.content for m in blocks]


@pytest.mark.asyncio
async def test_refresh_is_checked_only_on_sampling_and_uses_the_new_anchor(tmp_path):
    host = setup(tmp_path)
    context = _context(host, BUDGET)
    clock = context.run_context.time_provider.current_time
    clock.side_effect = [START, START + timedelta(seconds=43199), START + timedelta(hours=12), START + timedelta(hours=15)]
    builder = ContextBuilder(workspace_root=host.workspace)
    builder.bind_tool_context(context)
    state = AgentState(user_message="First", workspace_root=host.workspace)
    await builder.start_turn(state.user_message, state)
    clock.assert_not_awaited()
    messages = await builder.build(state)
    assert _blocks(messages) == [FIRST]
    assert messages.index(next(m for m in messages if m.content_kind == KIND)) < next(
        i for i, m in enumerate(messages) if m.is_user_input)
    fingerprint = builder.export_snapshot()["world_state"][SECTION]
    assert fingerprint == {
        "instructions": hashlib.sha1('["source-turn","Keep going.\\n检查"]'.encode()).hexdigest(),
        "deadline": hashlib.sha1(b"The task deadline is 2026-12-30 01:00:00 UTC.").hexdigest(),
    }
    assert _blocks(await builder.build(state)) == [FIRST]
    assert _blocks(await builder.build(state)) == [FIRST, REFRESH]
    assert _blocks(await builder.build(state)) == [FIRST, REFRESH]
    assert clock.await_count == 4
    assert builder.export_snapshot()["world_state"][SECTION]["instructions"] == fingerprint["instructions"]


@pytest.mark.asyncio
@pytest.mark.parametrize("interval", [None, 0])
async def test_unrefreshable_budget_survives_reload_without_duplicate_instructions(tmp_path, interval):
    host = setup(tmp_path)
    context = _context(host, {**BUDGET, "refresh_interval_seconds": interval})
    state = AgentState(user_message="First", workspace_root=host.workspace)
    builder = ContextBuilder(workspace_root=host.workspace)
    builder.bind_tool_context(context)
    assert _blocks(await builder.build("First", state)) == [FIRST]
    checkpoint = builder.export_snapshot()
    restored = ContextBuilder(workspace_root=host.workspace)
    restored.load_snapshot(checkpoint)
    restored.bind_tool_context(context)
    assert _blocks(await restored.build(state)) == [FIRST]
    assert _blocks(restored._local_compaction_input(restored._history)) == [FIRST]
    restored.start_new_context_window(state)
    assert "prefix_persistent_turn_budget" not in restored.export_snapshot()
    assert _blocks(await restored.build(state)) == [FIRST]
    context.run_context.time_provider.current_time.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("effort,source,internal,active", [
    ("low", "sdk", None, True), ("persistent", "sdk", None, False),
    ("persistent", "guardian", None, True), ("persistent", "subagent", None, True),
    ("persistent", "sdk", "memory_consolidation", True),
])
async def test_inactive_or_restricted_turn_has_no_budget_or_clock_read(tmp_path, effort, source, internal, active):
    host = setup(tmp_path)
    context = _context(host, BUDGET if active else None, effort, source, internal)
    context.run_context.clock_source = "external"
    builder = ContextBuilder(workspace_root=host.workspace)
    builder.bind_tool_context(context)
    assert not _blocks(await builder.build("Turn", AgentState(user_message="Turn", workspace_root=host.workspace)))
    assert SECTION not in builder.export_snapshot()["world_state"]
    context.run_context.time_provider.current_time.assert_not_awaited()


@pytest.mark.asyncio
async def test_external_clock_round_trip_uses_one_rpc_per_sampling_boundary(tmp_path):
    host = setup(tmp_path)
    service = AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=host.workspace)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        context = _context(host, BUDGET)
        context.run_context.clock_source = "external"
        context.run_context.turn_started_at_unix_ms = 0
        context.run_context.time_provider = service.make_app_server_time_provider(fallback_session=rpc.session)
        builder = ContextBuilder(workspace_root=host.workspace)
        builder.bind_tool_context(context)
        state = AgentState(user_message="First", workspace_root=host.workspace)
        for i, seconds in enumerate([0, 43199, 43200]):
            offset = len(rpc.transport.all_messages)
            pending = asyncio.create_task(builder.build("First", state) if not i else builder.build(state))
            try:
                read = await rpc.wait_for_notification("currentTime/read", after_index=offset, timeout=3)
                assert read["params"] == {"threadId": context.conversation_id}
                await rpc.transport.incoming.put(json.dumps({"jsonrpc": "2.0", "id": read["id"],
                    "result": {"currentTimeAt": START_MS // 1000 + seconds}}))
                messages = await asyncio.wait_for(pending, timeout=3)
                resolved = await rpc.wait_for_notification("serverRequest/resolved", after_index=offset)
                assert resolved["params"]["requestId"] == read["id"]
                reads = [m for m in rpc.transport.all_messages[offset:] if m.get("method") == "currentTime/read"]
                assert reads == [read]
                assert _blocks(messages) == ([FIRST] if i < 2 else [FIRST, REFRESH])
            finally:
                if not pending.done():
                    pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)
    finally:
        await rpc.close()
        await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("nonfatal", [True, False])
async def test_external_clock_error_never_uses_the_system_clock_and_a_retry_recovers(tmp_path, nonfatal):
    host = setup(tmp_path)
    context = _context(host, BUDGET)
    context.run_context.clock_source = "external"
    context.run_context.nonfatal_clock_read_errors = nonfatal
    clock = context.run_context.time_provider.current_time
    clock.side_effect = [RuntimeError("clock unavailable"), START, RuntimeError("clock unavailable")]
    builder = ContextBuilder(workspace_root=host.workspace)
    builder.bind_tool_context(context)
    state = AgentState(user_message="First", workspace_root=host.workspace)
    if nonfatal:
        assert not _blocks(await builder.build("First", state))
    else:
        with pytest.raises(RuntimeError, match="clock unavailable"):
            await builder.build("First", state)
    assert clock.await_count == 1
    assert SECTION not in builder.export_snapshot().get("world_state", {})
    messages = await builder.build(state) if nonfatal else await builder.build("First", state)
    assert _blocks(messages) == [FIRST]
    if nonfatal:
        assert _blocks(await builder.build(state)) == [FIRST]
    else:
        with pytest.raises(RuntimeError, match="clock unavailable"):
            await builder.build(state)
    assert clock.await_count == 3


@pytest.mark.asyncio
async def test_desktop_budget_on_responses_wire_restarts_for_each_turn_and_retires_once(tmp_path, monkeypatch):
    model = next(record for record in _native_bundled_model_catalog() if record["slug"] == "gpt-6.3-astra")
    instructions = model["model_messages"][SECTION]["instructions"]
    assert hashlib.sha256(instructions.encode()).hexdigest() == (
        "b784e84405095b662695b69719ac64dbeaaa0233c7eeb7ab2a3f2d4682d5b33c")
    persistent = model["model_messages"]["persistent_instructions"]
    assert hashlib.sha256(persistent.encode()).hexdigest() == (
        "f13237bcc5af66c6bd936b34c06238ff5e984139a71b9fc16f19a104a93af829")
    prefix = f"<developer_instructions>{instructions}</developer_instructions>\n\nThe task deadline is "
    tid = None
    async with _native_thread_endpoint(tmp_path, monkeypatch, model["slug"], "") as (workspace, endpoint):
        for efforts in (["persistent"], [None, "medium", None]):
            repo = ConversationRepository(tmp_path / "repository")
            service = AppServerService(repository=repo, default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                opened = await rpc.rpc(2, "thread/resume" if tid else "thread/start",
                    {"threadId": tid} if tid else {"cwd": str(workspace), "modelProvider": "paired_local"})
                tid = opened["thread"]["id"]
                for index, effort in enumerate(efforts, 3):
                    mark = len(rpc.transport.all_messages)
                    count = len(endpoint.requests)
                    reply = await rpc.rpc(index, "turn/start", {"threadId": tid,
                        "input": [{"type": "text", "text": f"Turn {count}"}], **({"effort": effort} if effort else {})})
                    event = await rpc.wait_for_notification("turn/completed", after_index=mark, timeout=20)
                    assert event["params"]["turn"]["status"] == "completed", event
                    assert len(endpoint.requests) == count + 1
                    body = endpoint.requests[-1].body
                    # Responses Lite has a developer-role additional_tools item, independent of messages.
                    namespace, = [group for item in body["input"] if item.get("type") == "additional_tools"
                                  for group in item["tools"] if group.get("name") == "functions"]
                    names = [tool["name"] for tool in namespace["tools"]]
                    assert names.count("request_user_input_async") == names.count("send_message_to_user_async") == 1
                    assert "send_user_message_async" not in names
                    texts = [part["text"] for item in body["input"] if item.get("role") == "developer"
                             and item.get("type") == "message" for part in item["content"] if part.get("type") == "input_text"]
                    assert hashlib.sha256(texts[0].encode()).hexdigest() == (
                        "6e6fec53f844610a8e2283eb363f6796ac96ae04a6ac9cdbaab04edc1b968655")
                    assert texts.count(f"<persistent_mode>\n{persistent}\n</persistent_mode>") == 1
                    assert sum(text.startswith(prefix) for text in texts) == min(count + 1, 2)
                    assert texts.count(REMOVAL) == int(count >= 2)
                    snapshot = repo.get_execution_context(tid).context_snapshot["world_state"][SECTION]
                    if count < 2:
                        assert body["reasoning"]["effort"] == "disabled"
                        literal = json.dumps([reply["turn"]["id"], instructions], ensure_ascii=False, separators=(",", ":"))
                        assert snapshot["instructions"] == hashlib.sha1(literal.encode()).hexdigest()
                    else:
                        assert snapshot == {}
            finally:
                await rpc.close()
                await service.shutdown()
