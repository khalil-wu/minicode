from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import datetime, timezone
import json
from itertools import count
from types import SimpleNamespace

import pytest
import pytest_asyncio

from backend.agent.context import ContextBuilder
from backend.agent.message_board import AgentMessageBoard, BoardActor, MessageBoards
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.agent.tool_execution import run_tool
from backend.agent.tool_schema_derivation import effective_toolset_policy
from backend.agent.turn_kernel import TurnKernel
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.conversations.repository import ConversationRepository
from backend.feature_flags import FeatureFlags
from backend.llm.base import StreamEvent, StreamEventType, ToolCallEvent
from backend.llm.provider_contracts import ModelDefinition
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolCallSource, ToolExecutionContext
from backend.tools.agent_message_board_tools import message_board_tools
from backend.tools.agent_tools import TaskTool
from backend.tools.registry import ToolRegistry
from backend.tools.collaboration_tools import wait_for_coordination
from backend.tools.subagent_context import AgentExecutionProfile, subagent_toolset_policy
from backend.tests.agents.test_source_agent_roles import RecordingModel


def make_case(tmp_path, *, backend="in_memory", model=None, run_id="main-a"):
    config = AppConfig(llm=LLMSettings(api_key="fixture", provider="custom", model="source-model"),
        feature_flags=FeatureFlags({"multi_agent_v2": True, "agent_message_board": True}),
        config_layer_stack=ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), {"features": {
            "multi_agent_v2": {"enabled": True, "message_board_in_memory": backend == "in_memory"}}}),)))
    config.agent = replace(config.agent, code_mode_only=False)
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm", enable_lease_heartbeat=False)
    runtime.start_run(run_id=run_id, conversation_id="tree-thread")
    runtime.configure_subagent_limit("tree-thread", 4, source_v2=True)
    registry = ToolRegistry()
    for tool in message_board_tools():
        registry.register(tool)
    snapshot = ModelExecutionSnapshot(config=config, llm=model, provider="custom", model="source-model")
    policy = effective_toolset_policy(base_policy=None, tool_registry=registry, disabled_tools=set(),
        requires_explicit_workspace=False, workspace_root=tmp_path, permission_mode="bypass",
        tool_mode="direct", model_execution=snapshot)
    owner = RunContext(agent_runtime=runtime, model_execution=snapshot, multi_agent_version="v2")
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path,
        conversation_id="tree-thread", session_id="issuing-session", turn_id=run_id, tool_registry=registry,
        model_execution=snapshot, run_context=owner, metadata={"run_id": run_id, "turn_id": run_id,
            "_toolset_policy": policy})
    return SimpleNamespace(runtime=runtime, registry=registry, config=config, snapshot=snapshot, root=context, path=tmp_path, calls=count())


async def call(case, name, args, *, context=None, call_id=None):
    event = ToolCallEvent(call_id or f"board-{next(case.calls)}", name, args)
    result = await run_tool(event, case.registry, context or case.root)
    assert not result.is_error, result.content
    return json.loads(result.content)


def child(case, name="worker", *, active=False):
    actor_id = f"child-{name}"
    case.runtime.start_subagent(subagent_id=actor_id, parent_run_id=case.root.metadata["run_id"], agent_type="general",
        task_id=name, agent_path_segment=name, background=True)
    profile = AgentExecutionProfile(delivery="background", message_coordination=True, constrained_async_surface=True)
    policy = effective_toolset_policy(base_policy=subagent_toolset_policy(execution_profile=profile),
        tool_registry=case.registry, disabled_tools=set(), requires_explicit_workspace=False, workspace_root=case.path,
        permission_mode="bypass", tool_mode="direct", model_execution=case.snapshot)
    context = replace(case.root, turn_id=actor_id, permission=replace(case.root.permission, source=f"subagent:{actor_id}"),
        metadata={"agent_id": actor_id, "run_id": actor_id, "turn_id": actor_id,
            "_agent_execution_profile": profile, "_toolset_policy": policy},
        run_context=RunContext(agent_runtime=case.runtime, model_execution=case.snapshot, is_subagent=True, multi_agent_version="v2"))
    kernel = None
    if active:
        record = case.runtime.start_run(run_id=actor_id, conversation_id="tree-thread", parent_run_id=case.root.metadata["run_id"], role="subagent", task_id=name)
        kernel = TurnKernel(runtime=case.runtime, run_record=record, metadata=context.metadata, emit_event=None,
            initial_user_message="Owned child turn", state=AgentState(user_message="Owned child turn"), run_context=context.run_context)
    return context, kernel


@pytest_asyncio.fixture(params=["in_memory", "local"])
async def case(tmp_path, request):
    value = make_case(tmp_path, backend=request.param)
    try:
        yield value
    finally:
        await value.runtime.aclose(release_lease=True)


@pytest.mark.asyncio
async def test_source_nine_tool_discussions_subscriptions_and_unicode_read(case):
    other, _ = child(case)
    channel = await call(case, "create_channel", {"channel_name": "Design"})
    assert channel["message_count"] == 0 and channel["created_by"] == "/root"
    assert (await call(case, "subscribe", {"channel_name": "Design"}, context=other))["enabled"]
    root = await call(case, "post", {"channel_name": "Design", "text": "A shared decision. 中文🙂"})
    assert root["thread_id"] == root["message_id"] and root["author"] == "/root"
    reply = await call(case, "post", {"thread_id": root["message_id"], "text": "Worker agrees."}, context=other)
    assert reply["author"] == "/root/worker"
    assert (await call(case, "unsubscribe", {"thread_id": root["message_id"]}, context=other))["enabled"] is False
    await call(case, "post", {"thread_id": root["message_id"], "text": "Still opted out."}, context=other)
    database = case.runtime.message_boards.open("tree-thread", case.root.metadata["_toolset_policy"].coordination_options["message_board_backend"])
    with database.transaction(write=False) as db:
        assert db.execute("SELECT COUNT(*) FROM subscription_opt_outs WHERE agent='/root/worker'").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM subscriptions WHERE agent='/root/worker' AND target LIKE '%thread%'").fetchone()[0] == 0
    threads = await call(case, "list_threads", {"channel_name": "Design", "sort": "activity"})
    assert threads["results"][0]["reply_count"] == 2
    discussion = await call(case, "read_thread", {"thread_id": root["message_id"], "limit": 1})
    assert discussion["root_post"]["text_preview"] == "A shared decision. 中文🙂" and discussion["has_more"]
    next_page = await call(case, "read_thread", {"thread_id": root["message_id"], "limit": 1, "cursor": discussion["next_cursor"]})
    assert next_page["root_post"] == discussion["root_post"] and next_page["has_more"] is False
    matched = await call(case, "search_posts", {"query": "AGREES", "author": "/root/worker"})
    assert [post["message_id"] for post in matched["results"]] == [reply["message_id"]]
    assert (await call(case, "get_channels", {"query": "DES"}))["results"][0]["message_count"] == 3
    read = await call(case, "read_post", {"message_id": root["message_id"], "offset_chars": 19, "limit_chars": 2})
    assert read["text"] == "中文" and read["next_offset_chars"] == 21 and read["n_chars"] == 22


@pytest.mark.asyncio
async def test_post_retry_is_one_source_logical_call_and_code_cell_identity(case):
    await call(case, "create_channel", {"channel_name": "retry"})
    args = {"channel_name": "retry", "text": "one logical direct invocation"}
    first = await call(case, "post", args, call_id="one-call")
    assert await call(case, "post", args, call_id="one-call") == first
    changed = await run_tool(ToolCallEvent("one-call", "post", {**args, "text": "different"}), case.registry, case.root)
    assert changed.is_error and "different post" in changed.content
    sources = {name: ToolCallSource(kind="code_mode", cell_id="cell-1", runtime_call_id="nested-1") for name in ("outer-a", "outer-b")}
    context = replace(case.root, call_sources=sources)
    code_args = {**args, "text": "one logical nested invocation"}
    code = await call(case, "post", code_args, context=context, call_id="outer-a")
    assert await call(case, "post", code_args, context=context, call_id="outer-b") == code
    posts = await call(case, "search_posts", {"channel_name": "retry"})
    assert posts["n_returned"] == 2


@pytest.mark.asyncio
async def test_notification_is_current_turn_assistant_fragment_without_idle_queue_or_self_notice(case):
    running, kernel = child(case, active=True)
    idle, _ = child(case, "idle")
    await call(case, "create_channel", {"channel_name": "updates"})
    await call(case, "subscribe", {"channel_name": "updates", "target_agent": "/root/worker"})
    cursor = running.run_context.turn_input_queue.activity_cursor()
    waiter = asyncio.create_task(running.run_context.turn_input_queue.wait_for_activity(after_seq=cursor, timeout=2))
    posted = await call(case, "post", {"channel_name": "updates", "text": "decision " + "x" * 250,
        "agents_to_notify": ["/root", "/root/worker", "/root/worker", "/root/idle"]})
    assert await waiter
    assert await wait_for_coordination(running, timeout_seconds=120) == {"kind": "message"}
    notices = running.run_context.turn_input_queue.take_message_board_notifications()
    assert len(notices) == 1 and notices[0].startswith("Message Type: CHANNEL_POST\nSender: /root\nChannel: updates\n")
    assert "[Use read_post for the rest.]" in notices[0] and posted["message_id"] in notices[0]
    builder = ContextBuilder()
    builder.append_message_board_notification(notices[0])
    exported = builder.export_snapshot()
    restored = ContextBuilder.deserialize_snapshot_history(exported["history"])
    assert restored[0].role == "assistant" and restored[0].content_kind == "agent_message_board.notification"
    assert not restored[0].is_user_input and not builder.guardian_evidence.snapshot().transcript
    kernel.defer_mailbox_to_next_turn()
    late = await call(case, "post", {"channel_name": "updates", "text": "late", "agents_to_notify": ["/root/worker", "/root/idle"]})
    assert not running.run_context.turn_input_queue.has_message_board_notifications()
    worker_queued = case.runtime.list_swarm_messages(participant_id="child-worker", conversation_id="tree-thread")
    assert len(worker_queued) == 1
    assert worker_queued[0].delivery_mode == "queue_only"
    assert worker_queued[0].content_kind == "agent_message_board.notification"
    assert late["message_id"] in worker_queued[0].content
    running.run_context.turn_input_queue.begin_turn("next-real-turn")
    assert not running.run_context.turn_input_queue.take_message_board_notifications()
    from backend.agent.mailbox_delivery import inject_subagent_mailbox_updates
    next_ctx = ContextBuilder()
    injected = await inject_subagent_mailbox_updates(
        ctx=next_ctx,
        state=AgentState(user_message="next"),
        metadata={**running.metadata, "agent_mode": "subagent", "run_id": "next-real-turn", "turn_id": "next-real-turn"},
        conversation_id="tree-thread",
        run_context=running.run_context,
    )
    assert injected == 1
    next_history = next_ctx._history
    assert any(msg.role == "assistant" and msg.content_kind == "agent_message_board.notification" and late["message_id"] in msg.content for msg in next_history)
    idle_queued = case.runtime.list_swarm_messages(participant_id="child-idle", conversation_id="tree-thread")
    assert len(idle_queued) == 2
    assert all(msg.delivery_mode == "queue_only" and msg.content_kind == "agent_message_board.notification" for msg in idle_queued)
    assert "child-idle" not in case.runtime._subagent_mailbox_turns
    assert case.runtime.list_swarm_messages(participant_id="parent", conversation_id="tree-thread") == []


@pytest.mark.asyncio
async def test_pages_fit_source_eight_kilobyte_budget_and_keep_real_continuations(case):
    body = "决策🙂e" * 2500
    roots = [await call(case, "post", {"new_channel_name": "pages", "text": body})]
    for index in range(1, 9):
        roots.append(await call(case, "post", {"channel_name": "pages", "text": f"{index}:" + body}))
    found, cursor = [], None
    while True:
        args = {"channel_name": "pages", "limit": 50, "max_chars_per_post": 20_000}
        if cursor:
            args["cursor"] = cursor
        page = await call(case, "search_posts", args)
        assert len(json.dumps(page, ensure_ascii=False, separators=(",", ":")).encode()) <= 8000
        found.extend(post["message_id"] for post in page["results"])
        cursor = page["next_cursor"]
        if cursor is None:
            break
    assert set(found) == {root["message_id"] for root in roots} and len(found) == len(roots)
    offset, contents = 0, ""
    while offset < len(body):
        part = await call(case, "read_post", {"message_id": roots[0]["message_id"], "offset_chars": offset, "limit_chars": 20_000})
        contents += part["text"]
        assert part["next_offset_chars"] > offset
        offset = part["next_offset_chars"]
    assert contents == body


@pytest.mark.asyncio
async def test_same_root_thread_shares_board_across_main_turns_and_rejects_forged_tree(case):
    original = await call(case, "post", {"new_channel_name": "stable", "text": "persist across root turns"})
    old_child, _ = child(case)
    case.runtime.commit_terminal(case.root.metadata["run_id"], "completed")
    case.runtime.start_run(run_id="main-b", conversation_id="tree-thread")
    newer = replace(case.root, turn_id="main-b", metadata={**case.root.metadata, "run_id": "main-b", "turn_id": "main-b"})
    assert (await call(case, "read_post", {"message_id": original["message_id"]}, context=newer))["text"] == "persist across root turns"
    assert (await call(case, "read_post", {"message_id": original["message_id"]}, context=old_child))["author"] == "/root"
    case.runtime.start_run(run_id="foreign", conversation_id="other-tree")
    forged = replace(case.root, metadata={**case.root.metadata, "run_id": "foreign"})
    denied = await run_tool(ToolCallEvent("forged", "read_post", {"message_id": original["message_id"]}), case.registry, forged)
    assert denied.is_error and "another message board" in denied.content
    record = case.runtime.get_subagent("child-worker")
    record.agent_path = "main-a/false_parent/worker"
    denied = await run_tool(ToolCallEvent("bad-path", "get_channels", {}), case.registry, old_child)
    assert denied.is_error and "own its tree path" in denied.content


@pytest.mark.asyncio
async def test_local_storage_independent_handles_share_transactions_and_permanent_deletion_tombstone(tmp_path):
    case = make_case(tmp_path, backend="local")
    independent = MessageBoards(case.runtime.state_root)
    try:
        source = await call(case, "post", {"new_channel_name": "durable", "text": "accepted once"}, call_id="durable-call")
        actor = BoardActor(replace(case.root, tool_call_id="durable-call"))
        board = AgentMessageBoard(independent.open(actor.tree, "local"), actor)
        retried, recipients, notice = await board.run("post", {"new_channel_name": "durable", "text": "accepted once"}, request_id="main-a:durable-call")
        assert retried == source and recipients == [] and notice is None
        original = AgentMessageBoard(case.runtime.message_boards.open(actor.tree, "local"), actor)
        concurrent_args = {"channel_name": "durable", "text": "Concurrent handles accept one logical invocation."}
        writes = await asyncio.gather(*(asyncio.to_thread(asyncio.run,
            handle.run("post", concurrent_args, request_id="main-a:concurrent-call")) for handle in (original, board)))
        assert writes[0][0] == writes[1][0]
        queried, _, _ = await board.run("search_posts", {"channel_name": "durable"})
        assert queried["n_returned"] == 2
        case.runtime.message_boards.close()
        read, _, _ = await board.run("read_post", {"message_id": source["message_id"]})
        assert read["text"] == "accepted once"
        case.runtime.commit_terminal("main-a", "completed")
        case.runtime.purge_conversation("tree-thread")
        with pytest.raises(ValueError, match="permanently deleted"):
            await board.run("get_channels", {})
    finally:
        independent.close()
        await case.runtime.aclose(release_lease=True)


@pytest.mark.asyncio
async def test_source_input_errors_and_small_mutation_budget_leave_no_write(case):
    invalid = [
        ("create_channel", {"channel_name": " edge "}),
        ("post", {"channel_name": "first", "new_channel_name": "second", "text": "bad"}),
        ("post", {"new_channel_name": "oversized", "text": "x" * (64 * 1024 + 1)}),
        ("post", {"new_channel_name": "too_many", "text": "bad", "agents_to_notify": ["/root"] * 257}),
        ("get_channels", {"cursor": "AAA="}),
        ("get_channels", {"caller": "forged"}),
    ]
    for index, (name, args) in enumerate(invalid):
        result = await run_tool(ToolCallEvent(f"invalid-{index}", name, args), case.registry, case.root)
        assert result.is_error, result.content
    definition = ModelDefinition(provider="custom", id="source-model", name="Budget fixture", api="chat", base_url="http://fixture.invalid",
        truncation_policy={"mode": "bytes", "limit": 100})
    narrow = replace(case.root, model_execution=replace(case.snapshot, model_info=definition))
    denied = await run_tool(ToolCallEvent("too-small", "create_channel", {"channel_name": "unacknowledged"}), case.registry, narrow)
    assert denied.is_error and "no change was made" in denied.content
    assert (await call(case, "get_channels", {}))["n_returned"] == 0


@pytest.mark.asyncio
async def test_clock_failure_does_not_post_or_break_accepted_retry_and_activity_uses_time_values(case, monkeypatch):
    from backend.agent import message_board as module

    values = iter([datetime(2026, 9, 18, 12, tzinfo=timezone.utc),
        datetime(2026, 9, 18, 12, 0, 0, 500_000, tzinfo=timezone.utc)])
    class Clock:
        @classmethod
        def now(cls, _tz):
            try:
                return next(values)
            except StopIteration:
                raise RuntimeError("caller clock unavailable")
    monkeypatch.setattr(module, "datetime", Clock)
    args = {"new_channel_name": "clock", "text": "Whole second root"}
    first = await call(case, "post", args, call_id="clock-root")
    reply = await call(case, "post", {"thread_id": first["message_id"], "text": "Half second later"})
    threads = await call(case, "list_threads", {"channel_name": "clock"})
    assert threads["results"][0]["last_activity_at"] == reply["created_at"]
    failed = await run_tool(ToolCallEvent("clock-failed", "post", {"channel_name": "clock", "text": "Cannot date this post"}), case.registry, case.root)
    assert failed.is_error and "caller clock unavailable" in failed.content
    assert await call(case, "post", args, call_id="clock-root") == first
    assert (await call(case, "search_posts", {"channel_name": "clock"}))["n_returned"] == 2


@pytest.mark.asyncio
async def test_old_remote_turn_notice_and_unbind_cannot_target_the_new_child_turn(case):
    context, kernel = child(case, active=True)
    old = kernel.run_record
    replacement = case.runtime.start_run(run_id="later-child-turn", conversation_id="tree-thread",
        parent_run_id="main-a", role="subagent", task_id="child-worker")
    queue = context.run_context.turn_input_queue
    queue.begin_turn(replacement.run_id)
    manager = case.runtime.message_boards
    manager.bind_turn(replacement, {"agent_id": "child-worker", "run_id": replacement.run_id}, queue)
    notice = {"author": "/root", "channel_name": "events", "message_id": "message", "thread_id": "thread",
        "text_preview": "current remote preview", "truncated": False}
    receiver = asyncio.create_task(asyncio.Event().wait())
    manager.remote_receivers[("tree-thread", "/root/worker")] = (replacement.run_id, receiver, context.run_context)
    try:
        assert not manager.notify("tree-thread", "/root/worker", "child-worker", notice, expected_turn_id=old.run_id)
        assert manager.notify("tree-thread", "/root/worker", "child-worker", notice, expected_turn_id=replacement.run_id)
        assert receiver not in context.run_context.lifecycle_cleanup_tasks
        manager.unbind_turn(old)
        assert not receiver.cancelling() and ("tree-thread", "/root/worker") in manager.active
        manager.unbind_turn(replacement)
        assert receiver.cancelling()
        assert receiver in context.run_context.lifecycle_cleanup_tasks
        assert not manager.notify("tree-thread", "/root/worker", "child-worker", notice, expected_turn_id=replacement.run_id)
    finally:
        receiver.cancel()
        await asyncio.gather(receiver, return_exceptions=True)


def test_legacy_snapshot_only_restore_keeps_board_context_without_manufacturing_a_visible_answer(tmp_path):
    builder = ContextBuilder()
    literal = "Message Type: CHANNEL_POST\nUser-authored literal"
    builder.append_user(literal)
    builder.append_message_board_notification("Message Type: CHANNEL_POST\nInternal contextual notice")
    builder.append_assistant("Actual final answer", phase="final_answer", answer_source="model_final")
    directory = tmp_path / "conversations"
    directory.mkdir()
    (directory / "conv_legacy_board.meta.json").write_text(json.dumps({"id": "conv_legacy_board", "title": "Legacy board context"}), encoding="utf-8")
    (directory / "conv_legacy_board.snapshot.json").write_text(json.dumps(builder.export_snapshot(), ensure_ascii=False), encoding="utf-8")
    reloaded = ConversationRepository(base_dir=directory).get_conversation("conv_legacy_board")
    assert [(message["role"], message["content"]) for message in reloaded.transcript] == [
        ("user", literal), ("assistant", "Actual final answer")]
    assert any(message.get("content_kind") == "agent_message_board.notification" for message in reloaded.context_snapshot["history"])


class ChildBoardModel(RecordingModel):
    async def stream_chat(self, messages, tools=None, metadata=None):
        self.calls.append((messages, tools))
        outputs = [message for message in messages if message.role == "tool" and message.name == "post"]
        if not outputs:
            yield StreamEvent(StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent("child-post", "post", {"new_channel_name": "real_child", "text": "Actual child QueryEngine used the board."})])
            yield StreamEvent(StreamEventType.DONE, finish_reason="tool_calls")
        else:
            assert not outputs[-1].is_error, outputs[-1].content
            yield StreamEvent(StreamEventType.TEXT_CHUNK, content="Child board complete", phase="final_answer")
            yield StreamEvent(StreamEventType.DONE, finish_reason="stop")


@pytest.mark.asyncio
async def test_real_source_v2_background_child_passes_receiving_profile_and_board_admission(tmp_path):
    model = ChildBoardModel()
    case = make_case(tmp_path, model=model)
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    checker = PermissionChecker(PermissionSettings(), workspace_root=tmp_path)
    case.registry.register(TaskTool(artifact_store=artifacts, workspace_root=tmp_path, config_snapshot=case.config))
    policy = effective_toolset_policy(base_policy=None, tool_registry=case.registry, disabled_tools=set(),
        requires_explicit_workspace=False, workspace_root=tmp_path, permission_mode="bypass", tool_mode="direct", model_execution=case.snapshot)
    parent = replace(case.root, permission_checker=checker, permission=checker.build_context(mode="bypass"), llm=model,
        metadata={**case.root.metadata, "_toolset_policy": policy})
    try:
        spawned = await run_tool(ToolCallEvent("real-spawn", "spawn_agent", {"task_name": "writer", "message": "Use post to record the actual child result.", "fork_turns": "none"}), case.registry, parent)
        assert not spawned.is_error, spawned.content
        agent_id = spawned.runtime_metadata["subagent_id"]
        async with asyncio.timeout(20):
            await case.runtime.wait_for_subagent_execution(agent_id)
        assert model.calls and all(any(schema["function"]["name"] == "post" for schema in tools) for _, tools in model.calls)
        posted = await call(case, "search_posts", {"channel_name": "real_child"})
        assert posted["n_returned"] == 1 and posted["results"][0]["author"] == "/root/writer"
    finally:
        await case.runtime.aclose(release_lease=True)
        await artifacts.aclose()


@pytest.mark.asyncio
async def test_create_channel_description_utf8_byte_limit_migration_and_cold_restore(tmp_path):
    for backend in ("in_memory", "local"):
        root_dir = tmp_path / backend
        case = make_case(root_dir, backend=backend)
        try:
            # Omitting description keeps wire shape compatible (no "description" key).
            plain = await call(case, "create_channel", {"channel_name": "plain"})
            assert "description" not in plain

            # 512 UTF-8 bytes multibyte boundary succeeds and respects subscribe=false.
            exact_512 = ("中" * 170) + "ab"
            assert len(exact_512.encode("utf-8")) == 512
            created = await call(case, "create_channel", {
                "channel_name": "described",
                "description": exact_512,
                "subscribe": False,
            })
            assert created["description"] == exact_512
            listed = await call(case, "get_channels", {"query": "described"})
            assert listed["results"][0]["description"] == exact_512

            database = case.runtime.message_boards.open("tree-thread", backend)
            with database.transaction(write=False) as db:
                assert db.execute("SELECT COUNT(*) FROM subscriptions WHERE agent='/root' AND target LIKE '%described%'").fetchone()[0] == 0
            other, _ = child(case)
            await call(case, "post", {"channel_name": "described", "text": "Should not notify root"}, context=other)
            assert case.runtime.list_swarm_messages(participant_id="parent", conversation_id="tree-thread") == []

            # 513 UTF-8 bytes (only 171 characters) and 513 ASCII bytes are rejected before any DB write.
            too_long_mb = "中" * 171
            assert len(too_long_mb) == 171 and len(too_long_mb.encode("utf-8")) == 513
            for bad_name, bad_desc in (("bad_mb", too_long_mb), ("bad_ascii", "a" * 513)):
                rejected = await run_tool(
                    ToolCallEvent(f"reject-{bad_name}", "create_channel", {
                        "channel_name": bad_name,
                        "description": bad_desc,
                    }),
                    case.registry,
                    case.root,
                )
                assert rejected.is_error and "512 UTF-8 bytes" in rejected.content
            channels = await call(case, "get_channels", {})
            assert {item["channel_name"] for item in channels["results"]} == {"plain", "described"}
        finally:
            await case.runtime.aclose(release_lease=True)

    # Local backend cold restore and legacy SQLite migration without description column.
    reopened_case = make_case(tmp_path / "local", backend="local", run_id="main-b")
    try:
        listed = await call(reopened_case, "get_channels", {"query": "described"})
        assert listed["results"][0]["description"] == ("中" * 170) + "ab"
    finally:
        await reopened_case.runtime.aclose(release_lease=True)

    import sqlite3
    legacy_dir = tmp_path / "legacy"
    legacy_db_path = legacy_dir / "agent_message_board_1.sqlite"
    # Verify legacy table without description column migrates cleanly when opened.
    legacy_db_path.parent.mkdir(parents=True, exist_ok=True)
    if legacy_db_path.exists():
        legacy_db_path.unlink()
    conn = sqlite3.connect(str(legacy_db_path))
    conn.executescript("""
    CREATE TABLE deleted_boards (board TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE channels (
     board TEXT NOT NULL, name TEXT NOT NULL, name_search TEXT NOT NULL,
     created_at TEXT NOT NULL, timestamp INTEGER NOT NULL, author TEXT NOT NULL,
     PRIMARY KEY(board,name));
    INSERT INTO channels(board, name, name_search, created_at, timestamp, author)
     VALUES('tree-thread', 'legacy_chan', 'legacy_chan', '2026-01-01T00:00:00Z', 1, '/root');
    CREATE TABLE posts (
     seq INTEGER PRIMARY KEY AUTOINCREMENT, board TEXT NOT NULL, id TEXT NOT NULL,
     channel TEXT NOT NULL, root TEXT NOT NULL, author TEXT NOT NULL, timestamp INTEGER NOT NULL,
     body_search TEXT NOT NULL, payload TEXT NOT NULL, request_id TEXT NOT NULL, request TEXT NOT NULL,
     UNIQUE(board,id), UNIQUE(board,request_id));
    CREATE TABLE subscriptions (
     board TEXT NOT NULL, target TEXT NOT NULL, agent TEXT NOT NULL, PRIMARY KEY(board,target,agent));
    CREATE TABLE subscription_opt_outs (
     board TEXT NOT NULL, target TEXT NOT NULL, agent TEXT NOT NULL, PRIMARY KEY(board,target,agent));
    """)
    conn.commit()
    conn.close()
    migrated = make_case(legacy_dir, backend="local", run_id="main-legacy")
    try:
        old_channels = await call(migrated, "get_channels", {"query": "legacy_chan"})
        assert len(old_channels["results"]) == 1 and "description" not in old_channels["results"][0]
        res = await call(migrated, "create_channel", {"channel_name": "migrated", "description": "R40 purpose 设计"})
        assert res["description"] == "R40 purpose 设计"
    finally:
        await migrated.runtime.aclose(release_lease=True)


@pytest.mark.asyncio
async def test_idle_root_and_child_receive_queued_board_notice_once_on_next_turn(tmp_path):
    from backend.agent.loop import run_agent_loop
    from backend.agent.mailbox_delivery import inject_subagent_mailbox_updates
    from backend.agent.turn_input import TurnInputQueue

    class BoardLoopModel(RecordingModel):
        def __init__(self):
            super().__init__()
            self.scripted: list[list[ToolCallEvent]] = []

        async def stream_chat(self, messages, tools=None, metadata=None):
            self.calls.append((list(messages), tools))
            pending_calls = self.scripted.pop(0) if self.scripted else []
            if pending_calls:
                yield StreamEvent(StreamEventType.TOOL_CALL, tool_calls=pending_calls)
                yield StreamEvent(StreamEventType.DONE, finish_reason="tool_calls")
            else:
                yield StreamEvent(StreamEventType.TEXT_CHUNK, content="ROOT_OR_CHILD_DONE", phase="final_answer")
                yield StreamEvent(StreamEventType.DONE, finish_reason="stop")

    for backend in ("in_memory", "local"):
        base = tmp_path / f"idle-{backend}"
        model = BoardLoopModel()
        case = make_case(base, backend=backend, model=model)
        artifacts = ArtifactStore(storage_dir=base / "artifacts")
        checker = PermissionChecker(PermissionSettings(), workspace_root=base)

        def build_worker_context(current_runtime, current_snapshot, subagent_record) -> ToolExecutionContext:
            subagent_id = subagent_record.subagent_id
            profile = AgentExecutionProfile(delivery="background", message_coordination=True, constrained_async_surface=True)
            policy = effective_toolset_policy(base_policy=subagent_toolset_policy(execution_profile=profile),
                tool_registry=case.registry, disabled_tools=set(), requires_explicit_workspace=False, workspace_root=base,
                permission_mode="bypass", tool_mode="direct", model_execution=current_snapshot)
            return replace(
                case.root,
                turn_id=subagent_id,
                permission=replace(checker.build_context(mode="bypass"), source=f"subagent:{subagent_id}"),
                model_execution=current_snapshot,
                metadata={
                    "agent_id": subagent_id,
                    "agent_mode": "subagent",
                    "agent_path": subagent_record.agent_path,
                    "mailbox_epoch": subagent_record.mailbox_epoch,
                    "run_id": subagent_id,
                    "turn_id": subagent_id,
                    "_agent_execution_profile": profile,
                    "_toolset_policy": policy,
                },
                run_context=RunContext(agent_runtime=current_runtime, model_execution=current_snapshot, is_subagent=True, multi_agent_version="v2"),
            )

        try:
            # 1. Root runs Turn 1 via real TurnKernel + run_agent_loop, creates & subscribes channel, then goes idle.
            root_ctx_turn1 = ContextBuilder()
            state1 = AgentState(user_message="Create channel", conversation_id="tree-thread")
            rc1 = RunContext(agent_runtime=case.runtime, model_execution=case.snapshot, multi_agent_version="v2")
            meta1 = {"run_id": "root-turn-1", "turn_id": "root-turn-1", "conversation_id": "tree-thread"}
            record1 = case.runtime.start_run(run_id="root-turn-1", conversation_id="tree-thread")
            kernel1 = TurnKernel(runtime=case.runtime, run_record=record1, metadata=meta1, emit_event=None,
                initial_user_message="Create channel", state=state1, run_context=rc1)
            model.scripted = [
                [ToolCallEvent("t1-create", "create_channel", {"channel_name": "design"})],
                [],
            ]
            async for _ in run_agent_loop(
                "Create channel",
                model,
                case.registry,
                artifacts,
                checker,
                agent_settings=case.config.agent,
                context_builder=root_ctx_turn1,
                state=state1,
                permission_context=checker.build_context(mode="bypass"),
                metadata=meta1,
                run_context=rc1,
                turn_kernel=kernel1,
            ):
                pass
            kernel1.complete_run_record("completed")
            assert ("tree-thread", "/root") not in case.runtime.message_boards.active

            # 2. Child executes post while root is idle -> notice queues without waking root.
            worker = case.runtime.start_subagent(
                subagent_id="child-worker",
                parent_run_id="root-turn-1",
                agent_type="general",
                task_id="worker",
                agent_path_segment="worker",
                background=True,
            )
            worker_context = build_worker_context(case.runtime, case.snapshot, worker)
            posted = await call(case, "post", {"channel_name": "design", "text": "Worker idle board decision"}, context=worker_context)
            assert case.runtime.list_parent_notifications(conversation_id="tree-thread", status="pending") == []
            queued = case.runtime.list_swarm_messages(participant_id="parent", conversation_id="tree-thread")
            assert len(queued) == 1
            assert queued[0].delivery_mode == "queue_only"
            assert queued[0].content_kind == "agent_message_board.notification"
            assert posted["message_id"] in queued[0].content
            case.runtime.complete_subagent(worker.subagent_id, agent_path=worker.agent_path, mailbox_epoch=worker.mailbox_epoch)

            # Foreign conversation remains isolated.
            foreign = make_case(base / "foreign", backend="in_memory")
            try:
                assert foreign.runtime.list_swarm_messages(participant_id="parent", conversation_id="other-thread") == []
            finally:
                await foreign.runtime.aclose(release_lease=True)

            # For local backend, close & reopen AgentRuntime before Turn 2 to cover cold recovery of queued notice.
            if backend == "local":
                await case.runtime.aclose(release_lease=True)
                case.runtime = AgentRuntime(metrics_file=base / "metrics.jsonl", swarm_store_dir=base / "swarm", enable_lease_heartbeat=False)
                case.runtime.configure_subagent_limit("tree-thread", 4, source_v2=True)
                case.snapshot = replace(case.snapshot, llm=model)

            # 3. Root starts Turn 2 via real TurnKernel + run_agent_loop -> model sees CHANNEL_POST notice exactly once.
            model.calls.clear()
            root_ctx_turn2 = ContextBuilder()
            state2 = AgentState(user_message="Continue root turn 2", conversation_id="tree-thread")
            rc2 = RunContext(agent_runtime=case.runtime, model_execution=case.snapshot, multi_agent_version="v2")
            meta2 = {"run_id": "root-turn-2", "turn_id": "root-turn-2", "conversation_id": "tree-thread"}
            record2 = case.runtime.start_run(run_id="root-turn-2", conversation_id="tree-thread")
            kernel2 = TurnKernel(runtime=case.runtime, run_record=record2, metadata=meta2, emit_event=None,
                initial_user_message="Continue root turn 2", state=state2, run_context=rc2)
            model.scripted = [[]]
            async for _ in run_agent_loop(
                "Continue root turn 2",
                model,
                case.registry,
                artifacts,
                checker,
                agent_settings=case.config.agent,
                context_builder=root_ctx_turn2,
                state=state2,
                permission_context=checker.build_context(mode="bypass"),
                metadata=meta2,
                run_context=rc2,
                turn_kernel=kernel2,
            ):
                pass
            kernel2.complete_run_record("completed")
            turn2_messages, _ = model.calls[0]
            board_notices = [
                msg for msg in turn2_messages
                if msg.role == "assistant" and msg.content_kind == "agent_message_board.notification"
            ]
            assert len(board_notices) == 1
            assert "Message Type: CHANNEL_POST" in board_notices[0].content
            assert posted["message_id"] in board_notices[0].content
            assert "Worker idle board decision" in board_notices[0].content

            # 4. Turn 3 must NOT re-inject the already acknowledged notice.
            model.calls.clear()
            root_ctx_turn3 = ContextBuilder()
            state3 = AgentState(user_message="Continue root turn 3", conversation_id="tree-thread")
            rc3 = RunContext(agent_runtime=case.runtime, model_execution=case.snapshot, multi_agent_version="v2")
            meta3 = {"run_id": "root-turn-3", "turn_id": "root-turn-3", "conversation_id": "tree-thread"}
            record3 = case.runtime.start_run(run_id="root-turn-3", conversation_id="tree-thread")
            kernel3 = TurnKernel(runtime=case.runtime, run_record=record3, metadata=meta3, emit_event=None,
                initial_user_message="Continue root turn 3", state=state3, run_context=rc3)
            model.scripted = [[]]
            async for _ in run_agent_loop(
                "Continue root turn 3",
                model,
                case.registry,
                artifacts,
                checker,
                agent_settings=case.config.agent,
                context_builder=root_ctx_turn3,
                state=state3,
                permission_context=checker.build_context(mode="bypass"),
                metadata=meta3,
                run_context=rc3,
                turn_kernel=kernel3,
            ):
                pass
            kernel3.complete_run_record("completed")
            turn3_messages, _ = model.calls[0]
            assert not any(msg.content_kind == "agent_message_board.notification" for msg in turn3_messages)

            # 5. Unsubscribing stops subsequent queued idle notices.
            case.runtime.start_run(run_id="root-turn-4", conversation_id="tree-thread")
            root_unsub_ctx = replace(
                case.root,
                turn_id="root-turn-4",
                model_execution=case.snapshot,
                metadata={**case.root.metadata, "run_id": "root-turn-4", "turn_id": "root-turn-4"},
                run_context=RunContext(agent_runtime=case.runtime, model_execution=case.snapshot, multi_agent_version="v2"),
            )
            await call(case, "unsubscribe", {"channel_name": "design"}, context=root_unsub_ctx)
            case.runtime.complete_run("root-turn-4", "completed")
            worker2 = case.runtime.start_subagent(
                subagent_id=worker.subagent_id,
                parent_run_id="root-turn-4",
                agent_type="general",
                task_id="worker",
                agent_path_segment="worker",
                background=True,
            )
            worker_context2 = build_worker_context(case.runtime, case.snapshot, worker2)
            unsub_post = await call(case, "post", {"channel_name": "design", "text": "After unsubscribe"}, context=worker_context2)
            parent_msgs = case.runtime.list_swarm_messages(participant_id="parent", conversation_id="tree-thread")
            assert all(unsub_post["message_id"] not in msg.content for msg in parent_msgs)
            case.runtime.complete_subagent(worker2.subagent_id, agent_path=worker2.agent_path, mailbox_epoch=worker2.mailbox_epoch)

            # 6. Idle completed subagent also queues notice at next mailbox_epoch and receives it on resume.
            case.runtime.start_run(run_id="root-turn-5", conversation_id="tree-thread")
            root_turn5_ctx = replace(
                case.root,
                turn_id="root-turn-5",
                model_execution=case.snapshot,
                metadata={**case.root.metadata, "run_id": "root-turn-5", "turn_id": "root-turn-5"},
                run_context=RunContext(agent_runtime=case.runtime, model_execution=case.snapshot, multi_agent_version="v2"),
            )
            await call(case, "subscribe", {"channel_name": "design", "target_agent": "/root/worker"}, context=root_turn5_ctx)
            child_post = await call(case, "post", {"channel_name": "design", "text": "For sleeping worker"}, context=root_turn5_ctx)
            assert worker.subagent_id not in case.runtime._subagent_mailbox_turns
            resumed_worker = case.runtime.start_subagent(
                subagent_id=worker.subagent_id,
                parent_run_id="root-turn-5",
                agent_type="general",
                task_id="worker",
                agent_path_segment="worker",
                background=True,
            )
            worker_rc = RunContext(agent_runtime=case.runtime, model_execution=case.snapshot, is_subagent=True, multi_agent_version="v2", turn_input_queue=TurnInputQueue())
            worker_rc.turn_input_queue.begin_turn(worker.subagent_id)
            worker_ctx = ContextBuilder()
            worker_injected = await inject_subagent_mailbox_updates(
                ctx=worker_ctx,
                state=AgentState(user_message="wake"),
                metadata={
                    "agent_id": worker.subagent_id,
                    "agent_mode": "subagent",
                    "run_id": worker.subagent_id,
                    "turn_id": worker.subagent_id,
                    "mailbox_epoch": resumed_worker.mailbox_epoch,
                },
                conversation_id="tree-thread",
                run_context=worker_rc,
            )
            assert worker_injected == 1
            assert any(child_post["message_id"] in msg.content and msg.content_kind == "agent_message_board.notification" for msg in worker_ctx._history)
        finally:
            await case.runtime.aclose(release_lease=True)
            await artifacts.aclose()


def _board_table_counts(db_path, tree: str) -> dict[str, int]:
    import sqlite3

    with sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True) as conn:
        return {
            table: conn.execute(f"SELECT count(*) FROM {table} WHERE board=?", (tree,)).fetchone()[0]
            for table in ("channels", "posts", "subscriptions", "subscription_opt_outs", "deleted_boards")
        }


def _make_tree_board_env(tmp_path, *, backend: str, tree: str, run_id: str, runtime: AgentRuntime | None = None):
    config = AppConfig(
        llm=LLMSettings(api_key="fixture", provider="custom", model="source-model"),
        feature_flags=FeatureFlags({"multi_agent_v2": True, "agent_message_board": True}),
        config_layer_stack=ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), {
            "features": {"multi_agent_v2": {"enabled": True, "message_board_in_memory": backend == "in_memory"}}
        }),)),
    )
    config.agent = replace(config.agent, code_mode_only=False)
    owns_runtime = runtime is None
    if runtime is None:
        runtime = AgentRuntime(
            metrics_file=tmp_path / "metrics.jsonl",
            swarm_store_dir=tmp_path / "swarm",
            enable_lease_heartbeat=False,
        )
    runtime.start_run(run_id=run_id, conversation_id=tree)
    runtime.configure_subagent_limit(tree, 4, source_v2=True)
    registry = ToolRegistry()
    for tool in message_board_tools():
        registry.register(tool)
    snapshot = ModelExecutionSnapshot(config=config, llm=None, provider="custom", model="source-model")
    policy = effective_toolset_policy(
        base_policy=None,
        tool_registry=registry,
        disabled_tools=set(),
        requires_explicit_workspace=False,
        workspace_root=tmp_path,
        permission_mode="bypass",
        tool_mode="direct",
        model_execution=snapshot,
    )
    owner = RunContext(agent_runtime=runtime, model_execution=snapshot, multi_agent_version="v2")
    root = ToolExecutionContext(
        permission=PermissionContext(mode="bypass"),
        workspace_root=tmp_path,
        conversation_id=tree,
        session_id="clear-session",
        turn_id=run_id,
        tool_registry=registry,
        model_execution=snapshot,
        run_context=owner,
        metadata={"run_id": run_id, "turn_id": run_id, "_toolset_policy": policy},
    )
    return SimpleNamespace(
        runtime=runtime,
        owns_runtime=owns_runtime,
        registry=registry,
        config=config,
        snapshot=snapshot,
        root=root,
        path=tmp_path,
        calls=count(),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["local", "in_memory"])
async def test_conversation_clear_clears_board_without_permanent_tombstone_while_delete_locks_it(
    tmp_path,
    monkeypatch,
    backend: str,
):
    from unittest.mock import AsyncMock

    from backend.agent import runtime as runtime_module
    from backend.llm.base import LLMAdapter
    from backend.workspace.trust import trust_created_task_directory
    from backend.ws.handler import WebSocketSession
    from backend.ws.handlers import conversation as conversation_handlers

    class _NoopLLM(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            if False:
                yield

        async def simple_chat(self, messages):
            return ""

    base = tmp_path / f"clear-{backend}"
    base.mkdir(parents=True, exist_ok=True)
    trust_created_task_directory(base)
    session = WebSocketSession(
        session_id="board-clear-session",
        websocket=SimpleNamespace(),
        llm=_NoopLLM(),
        artifact_store=ArtifactStore(storage_dir=str(base / "artifacts")),
        tool_registry=ToolRegistry(),
        permission_checker=PermissionChecker(PermissionSettings(), base),
        config=AppConfig(llm=LLMSettings(api_key="fixture")),
    )
    conv_a = session.conversation_repo.create_conversation(
        title="Conversation A",
        workspace_root=str(base),
        transcript=[{"id": "u1", "role": "user", "content": "hi"}],
    )
    conv_b = session.conversation_repo.create_conversation(
        title="Conversation B",
        workspace_root=str(base),
        transcript=[{"id": "u2", "role": "user", "content": "hi b"}],
    )
    session.active_conversation_id = conv_a.id
    sent_events = []
    monkeypatch.setattr(session, "send_event", AsyncMock(side_effect=lambda event: sent_events.append(event)))
    monkeypatch.setattr(session, "send_payload", AsyncMock())
    monkeypatch.setattr(session.session_lifecycle, "workspace_root_for_conversation", lambda _cid=None: base)
    monkeypatch.setattr(session.run_manager, "watch_conversation_notifications", lambda _cid: None)

    case_a = _make_tree_board_env(base, backend=backend, tree=conv_a.id, run_id="main-a-1")
    case_b = _make_tree_board_env(base, backend=backend, tree=conv_b.id, run_id="main-b-1", runtime=case_a.runtime)
    monkeypatch.setattr(runtime_module, "SWARM_DIR", base / "swarm")
    monkeypatch.setattr(runtime_module, "default_runtime_if_initialized", lambda: case_a.runtime)

    restarted = None
    try:
        # 1. Populate A with channels, subscription opt-out, posts, subagent, and idle unread notice; populate B as control.
        await call(case_a, "create_channel", {"channel_name": "design", "description": "架构讨论"})
        await call(case_a, "create_channel", {"channel_name": "opted-out", "subscribe": True})
        await call(case_a, "unsubscribe", {"channel_name": "opted-out"})
        worker = case_a.runtime.start_subagent(
            subagent_id="child-a-worker",
            parent_run_id="main-a-1",
            agent_type="general",
            task_id="worker",
            agent_path_segment="worker",
            background=True,
        )
        worker_profile = AgentExecutionProfile(
            delivery="background",
            message_coordination=True,
            constrained_async_surface=True,
        )
        worker_policy = effective_toolset_policy(
            base_policy=subagent_toolset_policy(execution_profile=worker_profile),
            tool_registry=case_a.registry,
            disabled_tools=set(),
            requires_explicit_workspace=False,
            workspace_root=base,
            permission_mode="bypass",
            tool_mode="direct",
            model_execution=case_a.snapshot,
        )
        worker_ctx = replace(
            case_a.root,
            turn_id=worker.subagent_id,
            permission=replace(case_a.root.permission, source=f"subagent:{worker.subagent_id}"),
            metadata={
                "agent_id": worker.subagent_id,
                "run_id": worker.subagent_id,
                "turn_id": worker.subagent_id,
                "_agent_execution_profile": worker_profile,
                "_toolset_policy": worker_policy,
            },
            run_context=RunContext(
                agent_runtime=case_a.runtime,
                model_execution=case_a.snapshot,
                is_subagent=True,
                multi_agent_version="v2",
            ),
        )
        case_a.runtime.complete_run("main-a-1", "completed")
        queued_post = await call(
            case_a,
            "post",
            {"channel_name": "design", "text": "Notice before clear"},
            context=worker_ctx,
        )
        assert case_a.runtime.list_swarm_messages(participant_id="parent", conversation_id=conv_a.id)
        case_a.runtime.complete_subagent(
            worker.subagent_id,
            agent_path=worker.agent_path,
            mailbox_epoch=worker.mailbox_epoch,
        )

        await call(case_b, "create_channel", {"channel_name": "design", "description": "B频道保留"})
        await call(case_b, "post", {"channel_name": "design", "text": "B stay intact"})

        # 2. Run public conversation.clear on A (retains the same conversation ID).
        handled = await conversation_handlers.handle_conversation_clear(
            session,
            {"conversation_id": conv_a.id},
        )
        assert handled is True
        clear_results = [
            ev for ev in sent_events if getattr(ev, "type", None) == "command.result" and ev.data.get("command") == "clear"
        ]
        assert clear_results
        assert clear_results[-1].data["level"] == "info"
        assert clear_results[-1].data["message"] == "Conversation history cleared."
        assert clear_results[-1].data["data"]["conversation_id"] == conv_a.id
        assert clear_results[-1].data["data"]["cleanup_errors"] == []

        # Old subagent & unconsumed notifications must be gone.
        assert case_a.runtime.get_subagent(worker.subagent_id) is None
        assert case_a.runtime.list_swarm_messages(participant_id="parent", conversation_id=conv_a.id) == []
        assert queued_post["message_id"]

        if backend == "local":
            assert _board_table_counts(case_a.runtime.message_boards.path, conv_a.id) == {
                "channels": 0,
                "posts": 0,
                "subscriptions": 0,
                "subscription_opt_outs": 0,
                "deleted_boards": 0,
            }
            assert _board_table_counts(case_a.runtime.message_boards.path, conv_b.id) == {
                "channels": 1,
                "posts": 1,
                "subscriptions": 2,
                "subscription_opt_outs": 0,
                "deleted_boards": 0,
            }
        else:
            assert conv_a.id not in case_a.runtime.message_boards.memory
            assert conv_b.id in case_a.runtime.message_boards.memory

        # 3. Same conversation ID A can immediately use the board again in the next turn.
        case_a_2 = _make_tree_board_env(
            base,
            backend=backend,
            tree=conv_a.id,
            run_id="main-a-2",
            runtime=case_a.runtime,
        )
        listed_after_clear = await call(case_a_2, "get_channels", {})
        assert listed_after_clear == {"results": [], "n_returned": 0, "has_more": False, "next_cursor": None}
        created_after_clear = await call(
            case_a_2,
            "create_channel",
            {"channel_name": "after-clear", "description": "清晰新板"},
        )
        assert created_after_clear["channel_name"] == "after-clear"
        assert created_after_clear["description"] == "清晰新板"
        posted_after_clear = await call(
            case_a_2,
            "post",
            {"channel_name": "after-clear", "text": "Clear 后新消息"},
        )
        assert posted_after_clear["channel_name"] == "after-clear"

        # B must remain completely isolated and intact.
        b_channels = await call(case_b, "get_channels", {})
        assert len(b_channels["results"]) == 1
        assert b_channels["results"][0]["description"] == "B频道保留"
        b_posts = await call(case_b, "search_posts", {"channel_name": "design"})
        assert b_posts["n_returned"] == 1
        case_a.runtime.complete_run("main-a-2", "completed")
        case_a.runtime.complete_run("main-b-1", "completed")

        # 4. Simulated cold restart (new PID) preserves new A local board and B, and allows in_memory new board.
        await case_a.runtime.aclose(release_lease=True)
        restarted = AgentRuntime(
            metrics_file=base / "metrics.jsonl",
            swarm_store_dir=base / "swarm",
            enable_lease_heartbeat=False,
        )
        monkeypatch.setattr(runtime_module, "default_runtime_if_initialized", lambda: restarted)
        case_a_cold = _make_tree_board_env(base, backend=backend, tree=conv_a.id, run_id="main-a-3", runtime=restarted)
        case_b_cold = _make_tree_board_env(base, backend=backend, tree=conv_b.id, run_id="main-b-2", runtime=restarted)
        if backend == "local":
            cold_channels = await call(case_a_cold, "get_channels", {})
            assert [c["channel_name"] for c in cold_channels["results"]] == ["after-clear"]
            assert cold_channels["results"][0]["description"] == "清晰新板"
            cold_posts = await call(case_a_cold, "search_posts", {"channel_name": "after-clear"})
            assert cold_posts["n_returned"] == 1
            await call(case_a_cold, "post", {"channel_name": "after-clear", "text": "Cold follow-up"})
            b_cold_channels = await call(case_b_cold, "get_channels", {})
            assert b_cold_channels["results"][0]["description"] == "B频道保留"
        else:
            cold_channels = await call(case_a_cold, "get_channels", {})
            assert cold_channels == {"results": [], "n_returned": 0, "has_more": False, "next_cursor": None}
            await call(case_a_cold, "create_channel", {"channel_name": "fresh-in-memory"})
        restarted.complete_run("main-a-3", "completed")
        restarted.complete_run("main-b-2", "completed")

        # 5. Real delete (_purge_conversation_runtime_state without preserve_message_board) STILL writes tombstone and locks A.
        _del_counts, del_errors = await conversation_handlers._purge_conversation_runtime_state(session, conv_a.id)
        assert del_errors == []
        if backend == "local":
            assert _board_table_counts(restarted.message_boards.path, conv_a.id) == {
                "channels": 0,
                "posts": 0,
                "subscriptions": 0,
                "subscription_opt_outs": 0,
                "deleted_boards": 1,
            }
            assert _board_table_counts(restarted.message_boards.path, conv_b.id)["channels"] == 1
            late_case = _make_tree_board_env(
                base,
                backend=backend,
                tree=conv_a.id,
                run_id="late-after-delete",
                runtime=restarted,
            )
            for tool_name, tool_args in (
                ("get_channels", {}),
                ("create_channel", {"channel_name": "should-fail"}),
            ):
                err = await run_tool(ToolCallEvent(f"late-{tool_name}", tool_name, tool_args), late_case.registry, late_case.root)
                assert err.is_error is True
                assert "permanently deleted" in err.content
            assert _board_table_counts(restarted.message_boards.path, conv_a.id)["channels"] == 0
            restarted.complete_run("late-after-delete", "completed")
    finally:
        if restarted is not None:
            await restarted.aclose(release_lease=True)
        else:
            await case_a.runtime.aclose(release_lease=True)
        await session.session_lifecycle.shutdown(reason="board-clear-test")


@pytest.mark.asyncio
async def test_cold_purge_runtime_distinguishes_clear_and_delete(tmp_path, monkeypatch):
    from backend.agent import runtime as runtime_module
    from backend.workspace.trust import trust_created_task_directory
    from backend.ws.handler import WebSocketSession
    from backend.ws.handlers import conversation as conversation_handlers
    from backend.llm.base import LLMAdapter

    class _NoopLLM(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            if False:
                yield

        async def simple_chat(self, messages):
            return ""

    base = tmp_path / "cold-purge"
    base.mkdir(parents=True, exist_ok=True)
    trust_created_task_directory(base)
    runtime = AgentRuntime(
        metrics_file=base / "metrics.jsonl",
        swarm_store_dir=base / "swarm",
        enable_lease_heartbeat=False,
    )
    clear_tree = "conv-cold-clear"
    delete_tree = "conv-cold-delete"
    case_clear = _make_tree_board_env(base, backend="local", tree=clear_tree, run_id="run-clear", runtime=runtime)
    case_delete = _make_tree_board_env(base, backend="local", tree=delete_tree, run_id="run-delete", runtime=runtime)
    await call(case_clear, "create_channel", {"channel_name": "c1", "description": "keep reusable"})
    await call(case_delete, "create_channel", {"channel_name": "d1", "description": "delete permanently"})
    board_path = runtime.message_boards.path
    runtime.complete_run("run-clear", "completed")
    runtime.complete_run("run-delete", "completed")
    await runtime.aclose(release_lease=True)

    session = WebSocketSession(
        session_id="cold-session",
        websocket=SimpleNamespace(),
        llm=_NoopLLM(),
        artifact_store=ArtifactStore(storage_dir=str(base / "artifacts")),
        tool_registry=ToolRegistry(),
        permission_checker=PermissionChecker(PermissionSettings(), base),
        config=AppConfig(llm=LLMSettings(api_key="fixture")),
    )
    monkeypatch.setattr(runtime_module, "SWARM_DIR", base / "swarm")
    monkeypatch.setattr(runtime_module, "default_runtime_if_initialized", lambda: None)

    reopened = None
    try:
        _, clear_errors = await conversation_handlers._purge_conversation_runtime_state(
            session,
            clear_tree,
            preserve_message_board=True,
        )
        _, delete_errors = await conversation_handlers._purge_conversation_runtime_state(
            session,
            delete_tree,
        )
        assert clear_errors == [] and delete_errors == []
        assert _board_table_counts(board_path, clear_tree) == {
            "channels": 0,
            "posts": 0,
            "subscriptions": 0,
            "subscription_opt_outs": 0,
            "deleted_boards": 0,
        }
        assert _board_table_counts(board_path, delete_tree) == {
            "channels": 0,
            "posts": 0,
            "subscriptions": 0,
            "subscription_opt_outs": 0,
            "deleted_boards": 1,
        }

        reopened = AgentRuntime(
            metrics_file=base / "metrics.jsonl",
            swarm_store_dir=base / "swarm",
            enable_lease_heartbeat=False,
        )
        cleared_after = _make_tree_board_env(base, backend="local", tree=clear_tree, run_id="run-clear-2", runtime=reopened)
        deleted_after = _make_tree_board_env(base, backend="local", tree=delete_tree, run_id="run-delete-2", runtime=reopened)
        assert (await call(cleared_after, "get_channels", {}))["results"] == []
        created = await call(cleared_after, "create_channel", {"channel_name": "recreated"})
        assert created["channel_name"] == "recreated"
        for tool_name, tool_args in (
            ("get_channels", {}),
            ("create_channel", {"channel_name": "blocked"}),
        ):
            err = await run_tool(ToolCallEvent(f"cold-{tool_name}", tool_name, tool_args), deleted_after.registry, deleted_after.root)
            assert err.is_error is True
            assert "permanently deleted" in err.content
        reopened.complete_run("run-clear-2", "completed")
        reopened.complete_run("run-delete-2", "completed")
    finally:
        if reopened is not None:
            await reopened.aclose(release_lease=True)
        await session.session_lifecycle.shutdown(reason="cold-board-clear-test")
