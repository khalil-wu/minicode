from __future__ import annotations

import asyncio
from datetime import datetime
from itertools import count
from pathlib import Path
import subprocess
from types import SimpleNamespace

import pytest
import pytest_asyncio
from starlette.websockets import WebSocketState

from backend.agent.message import UserCommand
from backend.artifact.store import ArtifactStore
from backend.bootstrap.app import AppBootstrap
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.conversations.repository import ConversationRepository
from backend.permissions.checker import PermissionChecker
from backend.tasks import scheduler as scheduler_module
from backend.tasks.scheduler import ScheduledTaskRun, TaskScheduler
from backend.tools.registry import ToolRegistry
from backend.ws.command_scope import resolve_command_scope
from backend.ws.handler import WebSocketSession
from backend.ws.handlers import mcp as handlers
from backend.ws.manager import WebSocketManager


class Socket:
    client_state = WebSocketState.CONNECTED
    application_state = WebSocketState.CONNECTED

    def __init__(self):
        self.messages = []

    async def send_json(self, payload):
        self.messages.append(payload)


async def drain_commands(session):
    dispatcher = session.command_dispatcher
    while dispatcher.command_tasks or dispatcher.execution_command_tasks:
        await asyncio.gather(*(dispatcher.command_tasks | dispatcher.execution_command_tasks))
    await session.event_outbox.drain_delivery()
    await session.event_outbox.drain_persistence()


@pytest_asyncio.fixture
async def resource_case(tmp_path, monkeypatch):
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "scheduled_tasks.json")
    project_a, execution_a = tmp_path / "project-a", tmp_path / "project-a" / "worktrees" / "owned-a"
    root_b, root_c = tmp_path / "project-b", tmp_path / "project-b" / "child"
    for root in (execution_a, root_b, root_c):
        root.mkdir(parents=True, exist_ok=True)
    repository = ConversationRepository(tmp_path / "conversations")
    owner = repository.create_conversation(conversation_id="conv_resource_a", workspace_root=str(project_a),
        execution_cwd=str(execution_a), worktree_path=str(execution_a), git_isolated=True)
    reader = repository.create_conversation(conversation_id="conv_resource_b", workspace_root=str(root_b),
        transcript=[{"role": "user", "content": "Retain B's input"}],
        model_selection={"provider": "openai", "model": "reader-model", "reasoning_effort": "low"})
    target = repository.create_conversation(conversation_id="conv_resource_c", workspace_root=str(root_c))
    same_project = repository.create_conversation(conversation_id="conv_resource_d", workspace_root=str(root_b))
    scheduler = TaskScheduler()
    monkeypatch.setattr(handlers, "_get_scheduler", lambda _session: scheduler)
    sessions = []

    def new_session():
        socket = Socket()
        session = WebSocketSession(session_id="scheduler-resource-session", websocket=socket, llm=None,
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"), tool_registry=ToolRegistry(),
            permission_checker=PermissionChecker(PermissionSettings(), root_b),
            config=AppConfig(llm=LLMSettings(api_key="fixture", model="reader-model")), mcp_manager=None)
        session.conversation_repo = repository
        session.active_conversation_id = reader.id
        session.session_lifecycle.workspace_root = root_b
        sessions.append(session)
        return session, socket

    session, socket = new_session()
    command_ids = count()

    async def dispatch(command_type, *, host=session, transport=socket, **fields):
        command_id = f"resource-command-{next(command_ids)}"
        command = UserCommand.from_ws_message({"type": command_type, "client_command_id": command_id, **fields})
        assert await host.command_dispatcher._dispatch_client_command(command, host.connection_generation)
        await host.event_outbox.drain_delivery()
        messages = [message for message in transport.messages if message.get("client_command_id") == command_id]
        receipt = next(message for message in messages if message["type"] == "command.result")
        return receipt, messages

    yield SimpleNamespace(session=session, socket=socket, scheduler=scheduler, repository=repository,
        owner=owner, reader=reader, target=target, same_project=same_project, execution_a=execution_a,
        root_b=root_b, root_c=root_c, dispatch=dispatch, new_session=new_session)
    for host in sessions:
        await drain_commands(host)
        await host.run_manager.shutdown_notification_wakes()
        host.run_manager.close_durable_queue()


@pytest.mark.asyncio
async def test_worker_edits_notify_both_windows_only_after_persistence(resource_case, monkeypatch):
    case = resource_case
    other, socket = case.new_session()
    manager = WebSocketManager()
    manager._sessions.update(primary=case.session, secondary=other)
    bootstrap = AppBootstrap(build_tool_registry=ToolRegistry, create_session_llm=lambda *_: None,
        ws_manager=manager, on_mcp_status_change=lambda *_: asyncio.sleep(0))
    bootstrap.task_scheduler = case.scheduler
    delivered = asyncio.Event()

    async def broadcast():
        await bootstrap._broadcast_scheduled_task_state()
        delivered.set()

    async def assert_changed_once():
        await asyncio.wait_for(delivered.wait(), timeout=2)
        delivered.clear()
        for host, transport in [(case.session, case.socket), (other, socket)]:
            await host.event_outbox.drain_delivery()
            events = [m for m in transport.messages if m["type"] == "scheduler.changed"]
            assert len(events) == 1 and not events[0].get("client_command_id")
            assert host.active_conversation_id == case.reader.id
            transport.messages.clear()

    case.scheduler.set_on_change(broadcast)
    await case.scheduler.start()
    try:
        scope = {"scheduler_scope": "global", "task_workspace_root": str(case.root_b)}
        config = {"name": "Sync", "prompt": "Check", "schedule": "0 9 * * 1", "timezone": "UTC"}
        added, _ = await case.dispatch("scheduler.add", **scope, **config)
        scope["task_id"] = added["data"]["task"]["id"]
        await assert_changed_once()
        with monkeypatch.context() as patch:
            def fail(*_args):
                raise OSError("cannot write task store")
            patch.setattr(case.scheduler, "_write_state_file", fail)
            with pytest.raises(OSError, match="cannot write"):
                await asyncio.to_thread(case.scheduler.toggle_task, scope["task_id"], False)
        assert not delivered.is_set()
        edited, _ = await case.dispatch("scheduler.update", **scope, **{**config, "name": "Edited"})
        assert edited["data"]["task"]["name"] == "Edited"
        await assert_changed_once()
        await case.dispatch("scheduler.remove", **scope)
        await assert_changed_once()
        assert not case.scheduler.list_tasks()
    finally:
        case.scheduler.set_on_change(None)
        await case.scheduler.stop()


@pytest.mark.asyncio
async def test_scheduled_inbox_uses_all_owned_results_with_a_click_cutoff_across_restart(resource_case):
    case = resource_case
    root, other = str(case.root_b), str(case.root_c)
    one = case.scheduler.add_task("One", "Check", "0 9 * * 1", workspace_root=root)
    two = case.scheduler.add_task("Two", "Check", "0 9 * * 1", workspace_root=other)
    shared = case.scheduler.add_task("Chat", "Update", "0 9 * * 1", workspace_root=root, conversation_id=case.reader.id)
    at = "2026-12-31T23:59:59.123+00:00"
    cutoff = int(datetime.fromisoformat(at).timestamp() * 1000)

    def add(run_id, task=one, status="completed", **overrides):
        run = ScheduledTaskRun(id=run_id, task_id=task.id, workspace_root=task.workspace_root, scheduled_at=at,
            status=status, finished_at=overrides.pop("finished_at", at), **overrides)
        case.scheduler._runs[run.id] = run

    for index in range(103):
        add(f"done-{index}")
    add("failed", two, "failed")
    add("later", two, "partial", finished_at="2026-12-31T23:59:59.124+00:00")
    add("already-read", read_at=cutoff - 1)
    add("active", status="running", finished_at=None)
    add("cancelled", status="cancelled")
    add("heartbeat", shared, conversation_id=case.reader.id)
    add("unknown", SimpleNamespace(id="missing", workspace_root=root))
    case.scheduler._save()
    scope = {"scheduler_scope": "global"}
    task_scope = {**scope, "task_workspace_root": root, "task_id": one.id}

    async def counts():
        receipt, messages = await case.dispatch("scheduler.unread_counts", **scope)
        assert receipt["level"] == "success"
        assert not any(m["type"] == "scheduler.list" for m in messages)
        assert receipt["data"]["counts"] == {key: len(ids) for key, ids in receipt["data"]["unread_runs"].items()}
        if receipt["data"]["counts"].get(one.id) == 1:
            assert receipt["data"]["unread_runs"][one.id] == ["done-0"]
        return receipt["data"]["counts"]

    assert len(case.scheduler.list_runs()) == 100
    assert await counts() == {one.id: 103, two.id: 2}
    read, _ = await case.dispatch("scheduler.mark_all_runs_read", **task_scope, read_at=cutoff)
    assert read["data"]["changed"] == 103
    assert await counts() == {two.id: 2}
    for flag in [False, True, False]:
        changed, _ = await case.dispatch("scheduler.set_run_read_state", **task_scope, run_id="done-0", is_read=flag)
        assert changed["data"]["changed"] == 1
        history, _ = await case.dispatch("scheduler.history", **task_scope, offset=100, limit=20)
        assert history["level"] == "info"
        row = next(r for r in history["data"]["runs"] if r["id"] == "done-0")
        assert (row["read_at"] is not None) == flag
    assert await counts() == {one.id: 1, two.id: 2}
    for expected in (2, 0):
        updated, _ = await case.dispatch("scheduler.mark_all_runs_read", **scope, read_at=cutoff)
        assert updated["data"]["changed"] == expected
    assert await counts() == {two.id: 1}
    cold = TaskScheduler()
    assert cold._runs["already-read"].read_at == cutoff - 1
    assert cold._runs["failed"].read_at == cold._runs["done-0"].read_at == cutoff
    assert all(cold._runs[key].read_at is None for key in ["later", "active", "cancelled", "heartbeat", "unknown"])
    assert case.session.active_conversation_id == case.reader.id


@pytest.mark.asyncio
async def test_inbox_rejects_malformed_or_misdirected_commands_without_broadening_scope(resource_case):
    case = resource_case
    root = str(case.root_b)
    task = case.scheduler.add_task("One", "Check", "0 9 * * 1", workspace_root=root)
    run = ScheduledTaskRun(task_id=task.id, workspace_root=root, status="completed")
    case.scheduler._runs[run.id] = run
    target = {"task_id": task.id, "task_workspace_root": root}
    all_read, single = "scheduler.mark_all_runs_read", "scheduler.set_run_read_state"
    for command, payload in [
        (all_read, {"read_at": bad}) for bad in [None, True, -1, 0, 1.2, "123", 2**53]
    ] + [
        (all_read, {"task_id": task.id, "read_at": 100}),
        (all_read, {"task_workspace_root": root, "read_at": 100}),
        (all_read, {"task_id": "", "task_workspace_root": root, "read_at": 100}),
        (all_read, {"run_id": run.id, "read_at": 100}),
        (all_read, {**target, "task_workspace_root": str(case.root_c), "read_at": 100}),
        (single, {**target, "is_read": True}),
        (single, {**target, "run_id": run.id, "is_read": "false"}),
        (single, {**target, "run_id": "missing", "is_read": True}),
        (single, {**target, "task_workspace_root": str(case.root_c), "run_id": run.id, "is_read": True}),
    ]:
        receipt, _ = await case.dispatch(command, scheduler_scope="global", **payload)
        assert receipt["level"] == "error", payload
        assert case.scheduler._runs[run.id].read_at is None


@pytest.mark.asyncio
async def test_runs_in_reads_each_real_chat_scope_without_navigating_the_reader(resource_case):
    case = resource_case
    roots = {case.owner.id: case.execution_a, case.reader.id: case.root_b,
        case.target.id: case.root_c, case.same_project.id: case.root_b}
    tasks = {str(root): case.scheduler.add_task(f"Task at {root.name}", "Keep its owner", "0 9 * * *", workspace_root=str(root))
        for root in {case.execution_a, case.root_b, case.root_c}}
    for conversation_id, root in roots.items():
        receipt, messages = await case.dispatch("scheduler.list", owner_conversation_id=conversation_id, workspace_root=str(root))
        assert receipt["level"] == "success"
        assert receipt["conversation_id"] == receipt["data"]["conversation_id"] == conversation_id
        assert receipt["workspace_root"] == receipt["data"]["workspace_root"] == str(root)
        assert [task["id"] for task in receipt["data"]["tasks"]] == [tasks[str(root)].id]
        snapshot = next(message for message in messages if message["type"] == "scheduler.list")
        assert snapshot["conversation_id"] == conversation_id and snapshot["workspace_root"] == str(root)
        assert case.session.active_conversation_id == case.reader.id
        assert case.session.session_lifecycle.workspace_root == case.root_b
    with pytest.raises(ValueError, match="owner is stale"):
        resolve_command_scope(case.session, {"owner_conversation_id": case.owner.id, "workspace_root": str(case.execution_a)})


@pytest.mark.asyncio
async def test_hidden_editor_keeps_caller_target_and_standalone_chat_distinct_through_real_dispatch(resource_case):
    case = resource_case
    original_reader = case.repository.get_conversation(case.reader.id).to_dict()
    scope = {"owner_conversation_id": case.owner.id, "workspace_root": str(case.execution_a)}
    configuration = {"name": "A's automation", "prompt": "Continue B", "schedule": "RRULE:FREQ=MINUTELY;INTERVAL=30",
        "permission_mode": "auto", "timezone": "UTC", "isolation": "workspace", "kind": "heartbeat",
        "conversation_id": case.reader.id}
    added, _ = await case.dispatch("scheduler.add", **scope, **configuration)
    assert added["level"] == "info"
    task = added["data"]["task"]
    assert task["workspace_root"] == str(case.execution_a) and task["conversation_id"] == case.reader.id
    assert added["conversation_id"] == added["data"]["conversation_id"] == case.owner.id

    edited, _ = await case.dispatch("scheduler.update", **scope, **{**configuration, "task_id": task["id"],
        "prompt": "Continue C after autosave", "conversation_id": case.target.id})
    assert edited["level"] == "info" and edited["data"]["task"]["conversation_id"] == case.target.id
    directed, messages = await case.dispatch("scheduler.list", owner_conversation_id=case.target.id,
        workspace_root=str(case.root_c), task_workspace_root=str(case.execution_a))
    assert directed["level"] == "success" and directed["conversation_id"] == case.target.id
    assert directed["data"]["workspace_root"] == str(case.root_c)
    assert next(message for message in messages if message["type"] == "scheduler.list")["workspace_root"] == str(case.execution_a)
    history, _ = await case.dispatch("scheduler.history", **scope, task_id=task["id"])
    assert history["level"] == "info" and history["conversation_id"] == case.owner.id and history["data"]["runs"] == []
    for enabled in (False, True):
        toggled, _ = await case.dispatch("scheduler.toggle", **scope, task_id=task["id"], enabled=enabled)
        assert toggled["level"] == "info" and toggled["data"]["task"]["enabled"] is enabled
        assert toggled["conversation_id"] == case.owner.id

    standalone, _ = await case.dispatch("scheduler.add", **scope, **{**configuration, "kind": "cron", "conversation_id": "",
        "prompt": "Create a new chat on each run", "execution_workspace_root": str(case.root_c)})
    assert standalone["level"] == "info" and standalone["data"]["task"]["conversation_id"] == ""
    assert standalone["data"]["task"]["kind"] == "cron"
    assert standalone["data"]["task"]["execution_workspace_root"] == str(case.root_c)
    removed, _ = await case.dispatch("scheduler.remove", **scope, task_id=task["id"])
    assert removed["level"] == "info" and removed["data"]["task_id"] == task["id"]
    assert [row["id"] for row in case.scheduler.list_tasks(workspace_root=str(case.execution_a))] == [standalone["data"]["task"]["id"]]
    assert case.session.active_conversation_id == case.reader.id and case.session.session_lifecycle.workspace_root == case.root_b
    assert case.session.selected_model == "reader-model"
    assert case.repository.get_conversation(case.reader.id).to_dict() == original_reader


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid", ["wrong-directory", "missing-owner", "implicit-owner"])
async def test_resource_opt_in_still_requires_the_real_owner_and_its_saved_directory(resource_case, invalid):
    case = resource_case
    scope = {"owner_conversation_id": case.owner.id, "workspace_root": str(case.execution_a)}
    if invalid == "wrong-directory":
        scope["workspace_root"] = str(case.root_b)
        expected = "Command workspace does not match the conversation workspace"
    elif invalid == "missing-owner":
        scope["owner_conversation_id"] = "conv_resource_missing"
        expected = "Conversation 'conv_resource_missing' was not found"
    else:
        scope = {"conversation_id": case.owner.id, "workspace_root": str(case.execution_a)}
        expected = "Command conversation owner is stale; switch back to the originating conversation and retry"
    receipt, messages = await case.dispatch("scheduler.list", **scope)
    assert receipt["level"] == "error" and receipt["message"] == expected
    assert not any(message["type"] == "scheduler.list" for message in messages)
    assert case.session.active_conversation_id == case.reader.id and case.session.session_lifecycle.workspace_root == case.root_b


@pytest.mark.asyncio
async def test_cold_recovery_dispatches_the_explicit_resource_owner_while_selected_actions_wait(resource_case):
    case = resource_case
    task = case.scheduler.add_task("Before crash", "Keep its target", "0 9 * * *", workspace_root=str(case.execution_a),
        conversation_id=case.target.id)
    saved = UserCommand(type="scheduler.update", data={"client_command_id": "saved-resource-edit",
        "owner_conversation_id": case.owner.id, "workspace_root": str(case.execution_a), "task_id": task.id,
        "name": "Recovered autosave", "prompt": "Only edit A's task", "schedule": "RRULE:FREQ=MINUTELY;INTERVAL=30",
        "permission_mode": "auto", "timezone": "UTC", "isolation": "workspace", "kind": "heartbeat", "conversation_id": case.target.id})
    selected = UserCommand(type="subagent.cancel", data={"client_command_id": "saved-selected-action",
        "owner_conversation_id": case.owner.id, "workspace_root": str(case.execution_a), "subagent_id": "child"})
    original_queue = case.session.run_manager.durable_client_commands
    assert original_queue.persist_client_command(saved) and original_queue.persist_client_command(selected)
    case.session.run_manager.close_durable_queue()

    cold, socket = case.new_session()
    dispatcher = cold.command_dispatcher
    await dispatcher._replay_pending_client_commands(cold.connection_generation)
    await drain_commands(cold)
    receipt = next(message for message in socket.messages
        if message["type"] == "command.result" and message.get("client_command_id") == "saved-resource-edit")
    assert receipt["level"] == "info" and receipt["conversation_id"] == case.owner.id
    assert receipt["data"]["task"]["conversation_id"] == case.target.id
    assert case.scheduler.list_tasks(workspace_root=str(case.execution_a))[0]["name"] == "Recovered autosave"
    assert cold.active_conversation_id == case.reader.id and cold.session_lifecycle.workspace_root == case.root_b
    assert [command.data["client_command_id"] for command in cold.run_manager.durable_client_commands.pending_client_commands()] == ["saved-selected-action"]
    assert dispatcher._client_command_seen(saved) and not dispatcher._client_command_seen(selected)


@pytest.mark.asyncio
async def test_global_scheduler_list_reads_persisted_orphan_roots_without_a_chat_projection(resource_case, tmp_path, monkeypatch):
    case = resource_case
    orphan_root = tmp_path / "scheduler-only-project"
    orphan_root.mkdir()
    tasks = [case.scheduler.add_task("Owned task", "Inspect A", "0 9 * * *", workspace_root=str(case.execution_a)),
        case.scheduler.add_task("Orphan cron", "No conversation owns this root", "0 10 * * *", workspace_root=str(orphan_root)),
        case.scheduler.add_task("Legacy unbound task", "Keep it visible", "0 11 * * *", workspace_root="")]
    restored = TaskScheduler()
    monkeypatch.setattr(handlers, "_get_scheduler", lambda _session: restored)

    receipt, messages = await case.dispatch("scheduler.list", scheduler_scope="global")

    assert receipt["level"] == "success"
    assert {task["id"] for task in receipt["data"]["tasks"]} == {task.id for task in tasks}
    assert receipt["data"]["scheduler_scope"] == "global"
    assert not any(message["type"] == "scheduler.list" for message in messages)
    assert case.session.active_conversation_id == case.reader.id
    assert case.session.session_lifecycle.workspace_root == case.root_b
    assert case.repository.get_conversation(case.reader.id).transcript[0]["content"] == "Retain B's input"


@pytest.mark.asyncio
async def test_global_scheduler_mutation_uses_the_captured_task_root_without_borrowing_a_chat(resource_case, tmp_path):
    case = resource_case
    orphan_root = tmp_path / "orphan-task-storage"
    orphan_root.mkdir()
    original = case.scheduler.add_task("Orphan task", "Original prompt", "0 9 * * *", workspace_root=str(orphan_root))
    unrelated = case.scheduler.add_task("Reader task", "Leave this alone", "0 10 * * *", workspace_root=str(case.root_b))
    configuration = {"task_id": original.id, "scheduler_scope": "global", "task_workspace_root": str(orphan_root),
        "name": "Edited orphan", "prompt": "Saved through its actual storage root", "schedule": "0 11 * * *",
        "kind": "cron", "permission_mode": "confirm", "timezone": "UTC", "isolation": "workspace"}

    receipt, messages = await case.dispatch("scheduler.update", **configuration)

    assert receipt["level"] == "info"
    assert receipt["data"]["task"]["workspace_root"] == str(orphan_root)
    assert receipt["data"]["task"]["prompt"] == configuration["prompt"]
    assert not any(message["type"] == "scheduler.list" for message in messages)
    assert case.scheduler.list_tasks(workspace_root=str(case.root_b))[0]["id"] == unrelated.id
    assert case.session.active_conversation_id == case.reader.id and case.session.session_lifecycle.workspace_root == case.root_b

    rejected, _ = await case.dispatch("scheduler.update", **{**configuration, "task_workspace_root": str(case.root_b), "prompt": "Wrong root"})
    assert rejected["level"] == "error" and "not found" in rejected["message"]
    assert case.scheduler.list_tasks(workspace_root=str(orphan_root))[0]["prompt"] == configuration["prompt"]


@pytest.mark.asyncio
async def test_global_scheduler_toggle_and_history_keep_the_task_and_run_resource_root(resource_case, tmp_path):
    case = resource_case
    orphan_root = tmp_path / "orphan-history"
    orphan_root.mkdir()
    task = case.scheduler.add_task("Orphan history", "Keep real errors", "0 9 * * *", workspace_root=str(orphan_root))
    run = ScheduledTaskRun(id="orphan-real-failure", task_id=task.id, status="failed", workspace_root=str(orphan_root),
        result_summary="Original scheduled command failed", error="Real scheduler failure")
    other = ScheduledTaskRun(id="other-root-run", task_id=task.id, status="completed", workspace_root=str(case.root_b))
    case.scheduler._runs.update({run.id: run, other.id: other})
    scope = {"scheduler_scope": "global", "task_workspace_root": str(orphan_root), "task_id": task.id}

    history, messages = await case.dispatch("scheduler.history", offset=0, limit=50, **scope)
    assert [row["id"] for row in history["data"]["runs"]] == [run.id]
    assert history["data"]["runs"][0]["error"] == "Real scheduler failure"
    assert not any(message["type"] == "scheduler.list" for message in messages)

    receipt, messages = await case.dispatch("scheduler.toggle", enabled=False, **scope)
    assert receipt["data"]["task"]["enabled"] is False
    assert receipt["data"]["task"]["workspace_root"] == str(orphan_root)
    assert not any(message["type"] == "scheduler.list" for message in messages)
    assert case.session.active_conversation_id == case.reader.id and case.session.session_lifecycle.workspace_root == case.root_b


@pytest.mark.asyncio
async def test_conversation_delete_stops_cancellable_scheduler_claim_and_preserves_uncancellable(resource_case, tmp_path, monkeypatch):
    from backend.agent.conversation_query_guard import conversation_query_guards
    from backend.ws.handlers import conversation as conv_handlers

    case = resource_case
    monkeypatch.setattr("backend.tasks.scheduler.get_global_scheduler", lambda on_fire=None: case.scheduler)
    conv = case.repository.create_conversation(conversation_id="conv_sched_del", workspace_root=str(case.root_b))
    started = asyncio.Event()
    cleaned = asyncio.Event()
    guards = conversation_query_guards()

    async def on_fire(task, run):
        claim = guards.try_start(task.conversation_id, owner_id=f"sched:{run.id}")
        assert claim is not None
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            guards.end(claim)
            cleaned.set()

    case.scheduler._on_fire = on_fire
    case.scheduler.set_heartbeat_gate(lambda t, manual=False: None)
    task = case.scheduler.add_task(
        "Heartbeat on target",
        "Check workspace",
        "0 9 * * *",
        workspace_root=str(case.root_b),
        conversation_id=conv.id,
        kind="heartbeat",
    )
    run = case.scheduler.run_now(task.id, workspace_root=str(case.root_b))
    assert run is not None
    await asyncio.wait_for(started.wait(), timeout=2)
    assert guards.active_claim(conv.id) is not None

    # Deleting directly via conversation.delete must cancel the scheduler worker
    # BEFORE trying to claim the conversation mutation fence.
    case.socket.messages.clear()
    await conv_handlers.handle_conversation_delete(
        case.session,
        {"conversation_id": conv.id, "client_command_id": "del-sched-1"},
    )
    await drain_commands(case.session)
    await case.session.event_outbox.drain_delivery()

    assert cleaned.is_set()
    assert case.repository.get_conversation(conv.id) is None
    assert task.id not in case.scheduler._tasks
    assert guards.active_claim(conv.id) is None
    del_receipt = next(m for m in case.socket.messages if m.get("type") == "command.result" and m.get("command") == "conversation.delete")
    assert del_receipt["level"] == "success" and del_receipt["data"]["deleted"] is True

    # Un-cancellable scheduler worker still aborts deletion safely and unlocks delete fence.
    monkeypatch.setattr(conv_handlers, "CANCELLATION_DRAIN_TIMEOUT_SECONDS", 0.05)
    conv2 = case.repository.create_conversation(conversation_id="conv_sched_stuck", workspace_root=str(case.root_b))
    stuck_started = asyncio.Event()
    stuck_release = asyncio.Event()

    async def on_stuck_fire(t, r):
        claim = guards.try_start(t.conversation_id, owner_id=f"sched:{r.id}")
        stuck_started.set()
        try:
            while not stuck_release.is_set():
                try:
                    await asyncio.shield(stuck_release.wait())
                except asyncio.CancelledError:
                    continue
        finally:
            if claim is not None:
                guards.end(claim)

    case.scheduler._on_fire = on_stuck_fire
    task2 = case.scheduler.add_task("Stuck", "Wait", "0 9 * * *", workspace_root=str(case.root_b), conversation_id=conv2.id)
    case.scheduler.run_now(task2.id, workspace_root=str(case.root_b))
    await asyncio.wait_for(stuck_started.wait(), timeout=2)
    try:
        case.socket.messages.clear()
        await conv_handlers.handle_conversation_delete(
            case.session,
            {"conversation_id": conv2.id, "client_command_id": "del-sched-stuck"},
        )
        await drain_commands(case.session)
        await case.session.event_outbox.drain_delivery()
        err_receipt = next(m for m in case.socket.messages if m.get("type") == "command.result" and m.get("command") == "conversation.delete")
        assert err_receipt["level"] == "error" and err_receipt["data"]["reason"] == "scheduled_run_active"
        assert case.repository.get_conversation(conv2.id) is not None
        assert conv2.id not in case.scheduler._delete_fenced_conversations
    finally:
        stuck_release.set()
        await case.scheduler.destroy_for_conversation(conv2.id)


def _init_git_repo(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=path, check=True, capture_output=True, text=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=path, check=True, capture_output=True, text=True)
    subprocess.run(["git", "config", "user.name", "Test User"], cwd=path, check=True, capture_output=True, text=True)
    subprocess.run(["git", "commit", "--allow-empty", "-m", "init"], cwd=path, check=True, capture_output=True, text=True)
    return path.resolve()


@pytest.mark.asyncio
async def test_scheduler_on_change_broadcasts_global_invalidation_and_worktree_safe_scoped_snapshots(tmp_path, monkeypatch):
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "scheduled_tasks.json")
    repo_a = _init_git_repo(tmp_path / "project-a")
    repo_b = _init_git_repo(tmp_path / "project-b")
    worktree_a = tmp_path / "worktrees" / "wt-a"
    subprocess.run(["git", "-C", str(repo_a), "worktree", "add", "-b", "wt-a", str(worktree_a)],
                   check=True, capture_output=True, text=True)
    worktree_a = worktree_a.resolve()

    repository = ConversationRepository(tmp_path / "conversations")
    conv_a = repository.create_conversation(conversation_id="conv_sched_a", workspace_root=str(repo_a))
    conv_b = repository.create_conversation(conversation_id="conv_sched_b", workspace_root=str(repo_b))

    manager = WebSocketManager()
    bootstrap = AppBootstrap(
        build_tool_registry=lambda: ToolRegistry(),
        create_session_llm=lambda *_args, **_kwargs: None,
        ws_manager=manager,
        on_mcp_status_change=lambda *_args, **_kwargs: asyncio.sleep(0),
    )
    scheduler = TaskScheduler()
    bootstrap.task_scheduler = scheduler
    monkeypatch.setattr(handlers, "_get_scheduler", lambda _session: scheduler)

    scheduled_count = 0
    completed_count = 0
    broadcasts_settled = asyncio.Event()
    broadcasts_settled.set()

    def tracked_on_change():
        nonlocal scheduled_count
        scheduled_count += 1
        broadcasts_settled.clear()

        async def _run():
            nonlocal completed_count
            try:
                await bootstrap._broadcast_scheduled_task_state()
            finally:
                completed_count += 1
                if completed_count >= scheduled_count:
                    broadcasts_settled.set()

        return _run()

    scheduler.set_on_change(tracked_on_change)

    created_sessions: list[WebSocketSession] = []

    def make_session(session_id: str, conversation_id: str | None, mounted_root: Path | None):
        socket = Socket()
        root_for_checker = mounted_root or tmp_path
        session = WebSocketSession(
            session_id=session_id,
            websocket=socket,
            llm=None,
            artifact_store=ArtifactStore(storage_dir=tmp_path / f"artifacts-{session_id}"),
            tool_registry=ToolRegistry(),
            permission_checker=PermissionChecker(PermissionSettings(), root_for_checker),
            config=AppConfig(llm=LLMSettings(api_key="fixture", model="test-model")),
            mcp_manager=None,
            ws_manager=manager,
        )
        session.conversation_repo = repository
        session.active_conversation_id = conversation_id
        session.session_lifecycle.workspace_root = mounted_root
        manager._sessions[session_id] = session
        created_sessions.append(session)
        return session, socket

    session_a, socket_a = make_session("sess-a", conv_a.id, repo_a)
    session_b, socket_b = make_session("sess-b", conv_b.id, repo_b)
    session_c, socket_c = make_session("sess-c", None, None)

    cmd_seq = count()

    async def dispatch_cmd(host: WebSocketSession, transport: Socket, command_type: str, **fields):
        cid = f"sched-cmd-{next(cmd_seq)}"
        cmd = UserCommand.from_ws_message({"type": command_type, "client_command_id": cid, **fields})
        assert await host.command_dispatcher._dispatch_client_command(cmd, host.connection_generation)
        await host.event_outbox.drain_delivery()
        receipt = next(m for m in transport.messages if m.get("type") == "command.result" and m.get("client_command_id") == cid)
        return receipt, cid

    try:
        task_b = scheduler.add_task("Task B", "Inspect B", "0 10 * * *", workspace_root=str(repo_b), conversation_id=conv_b.id, kind="heartbeat")
        task_a = scheduler.add_task("Task A", "Inspect A", "0 9 * * *", workspace_root=str(repo_a), conversation_id=conv_a.id, kind="heartbeat")
        await asyncio.wait_for(broadcasts_settled.wait(), timeout=2)

        phase_gate = asyncio.Event()
        hold_run = False
        next_outcome: dict[str, str] = {"status": "completed", "summary": "R46 scheduled result", "error": ""}

        async def on_fire(t, r):
            # Simulate first-run worktree creation rebinding while session_a keeps repo_a mounted.
            if repository.get_conversation(conv_a.id).worktree_path != str(worktree_a):
                repository.update_workspace_binding(
                    conv_a.id,
                    workspace_root=str(worktree_a),
                    git_branch="wt-a",
                    worktree_path=str(worktree_a),
                    git_isolated=True,
                )
            if r.start_receipt is not None and not r.start_receipt.done():
                r.start_receipt.set_result({"status": "started", "turn_id": r.id})
            if hold_run:
                await phase_gate.wait()
            return {
                "status": next_outcome["status"],
                "workspace_root": str(repo_a),
                "execution_workspace_root": str(worktree_a),
                "conversation_id": conv_a.id,
                "summary": next_outcome["summary"],
                "error": next_outcome["error"],
            }

        scheduler._on_fire = on_fire
        scheduler.set_heartbeat_gate(lambda t, manual=False: None)

        # 1) run_now receipt distinguishes running acceptance from completion, then completed reaches global & scoped A without empty root.
        for sock in (socket_a, socket_b, socket_c):
            sock.messages.clear()
        hold_run = True
        phase_gate.clear()
        run_receipt, _ = await dispatch_cmd(session_a, socket_a, "scheduler.run_now", task_id=task_a.id, owner_conversation_id=conv_a.id, workspace_root=str(repo_a))
        assert run_receipt["level"] == "info"
        assert session_a.session_lifecycle.current_workspace_root() is None  # mounted repo_a != worktree_a

        global_running, _ = await dispatch_cmd(session_a, socket_a, "scheduler.list", scheduler_scope="global")
        running_a = next(r for r in global_running["data"]["runs"] if r["task_id"] == task_a.id)
        assert running_a["status"] in {"pending", "running"} and running_a["finished_at"] is None

        phase_gate.set()
        worker_a = scheduler._run_tasks[running_a["id"]]
        await asyncio.wait_for(worker_a, timeout=2)
        await asyncio.sleep(0)
        await asyncio.wait_for(broadcasts_settled.wait(), timeout=2)
        for sess in created_sessions:
            await sess.event_outbox.drain_delivery()

        for sock in (socket_a, socket_b, socket_c):
            changed = [m for m in sock.messages if m.get("type") == "scheduler.changed"]
            assert changed, f"expected scheduler.changed on {sock}"
            assert all(not m.get("client_command_id") for m in changed)

        assert not [m for m in socket_c.messages if m.get("type") == "scheduler.list"], "no-workspace session must never receive empty scheduler.list"
        assert not [m for m in socket_a.messages if m.get("type") == "scheduler.list" and m.get("workspace_root") == ""]

        unsolicited_a = [m for m in socket_a.messages if m.get("type") == "scheduler.list" and not m.get("client_command_id")]
        assert unsolicited_a[-1]["workspace_root"] == str(repo_a)
        assert unsolicited_a[-1]["conversation_id"] == conv_a.id
        completed_a = next(r for r in unsolicited_a[-1]["runs"] if r["id"] == running_a["id"])
        assert completed_a["status"] == "completed" and completed_a["result_summary"] == "R46 scheduled result"

        unsolicited_b = [m for m in socket_b.messages if m.get("type") == "scheduler.list" and not m.get("client_command_id")]
        assert all(m["workspace_root"] == str(repo_b) and [t["id"] for t in m["tasks"]] == [task_b.id] and m["runs"] == [] for m in unsolicited_b)

        global_done, _ = await dispatch_cmd(session_a, socket_a, "scheduler.list", scheduler_scope="global")
        global_run_done = next(r for r in global_done["data"]["runs"] if r["id"] == running_a["id"])
        assert global_run_done["status"] == "completed" and global_run_done["result_summary"] == "R46 scheduled result"

        # 2) Failed run end-state reaches both global invalidation and scoped A without empty-root or cross-owner leakage.
        for sock in (socket_a, socket_b, socket_c):
            sock.messages.clear()
        hold_run = False
        next_outcome = {"status": "failed", "summary": "", "error": "Real failure exit 2"}
        run_fail = scheduler.run_now(task_a.id, workspace_root=str(repo_a))
        assert run_fail is not None
        await asyncio.wait_for(scheduler._run_tasks[run_fail.id], timeout=2)
        await asyncio.sleep(0)
        await asyncio.wait_for(broadcasts_settled.wait(), timeout=2)
        for sess in created_sessions:
            await sess.event_outbox.drain_delivery()

        assert any(m.get("type") == "scheduler.changed" for m in socket_a.messages)
        assert not [m for m in socket_c.messages if m.get("type") == "scheduler.list"]
        unsolicited_a_fail = [m for m in socket_a.messages if m.get("type") == "scheduler.list" and not m.get("client_command_id")]
        failed_row = next(r for r in unsolicited_a_fail[-1]["runs"] if r["id"] == run_fail.id)
        assert failed_row["status"] == "failed" and failed_row["error"] == "Real failure exit 2"

        # 3) Cancelled run end-state broadcasts scheduler.changed and scoped cancellation without empty root.
        for sock in (socket_a, socket_b, socket_c):
            sock.messages.clear()
        hold_run = True
        phase_gate.clear()
        run_cancel = scheduler.run_now(task_a.id, workspace_root=str(repo_a))
        assert run_cancel is not None
        cancel_worker = scheduler._run_tasks[run_cancel.id]
        await asyncio.wait_for(run_cancel.start_receipt, timeout=2)
        assert scheduler.cancel_run(run_cancel.id, workspace_root=str(repo_a)) is True
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(cancel_worker, timeout=2)
        await asyncio.sleep(0)
        await asyncio.wait_for(broadcasts_settled.wait(), timeout=2)
        for sess in created_sessions:
            await sess.event_outbox.drain_delivery()

        assert any(m.get("type") == "scheduler.changed" for m in socket_a.messages)
        unsolicited_a_cancel = [m for m in socket_a.messages if m.get("type") == "scheduler.list" and not m.get("client_command_id")]
        cancelled_row = next(r for r in unsolicited_a_cancel[-1]["runs"] if r["id"] == run_cancel.id)
        assert cancelled_row["status"] == "cancelled"

        # 4) Cross-project mismatch safety: session_b mounted on repo_b pointing to A's worktree conversation must NEVER receive repo_b scheduler.list labeled for A.
        conv_mismatch = repository.create_conversation(
            conversation_id="conv_sched_mismatch",
            workspace_root=str(repo_a),
            worktree_path=str(worktree_a),
            git_isolated=True,
        )
        session_b.active_conversation_id = conv_mismatch.id
        assert await bootstrap._scoped_scheduler_workspace_root(session_b) == ""

        # 5) Cold recovery control: a fresh TaskScheduler + fresh session preserves terminal runs and summaries.
        restored = TaskScheduler()
        monkeypatch.setattr(handlers, "_get_scheduler", lambda _session: restored)
        cold_session, cold_socket = make_session("sess-cold", None, None)
        cold_global, _ = await dispatch_cmd(cold_session, cold_socket, "scheduler.list", scheduler_scope="global")
        by_id = {r["id"]: r for r in cold_global["data"]["runs"]}
        assert by_id[running_a["id"]]["status"] == "completed" and by_id[running_a["id"]]["result_summary"] == "R46 scheduled result"
        assert by_id[run_fail.id]["status"] == "failed" and by_id[run_fail.id]["error"] == "Real failure exit 2"
        assert by_id[run_cancel.id]["status"] == "cancelled"
        cold_hist, _ = await dispatch_cmd(cold_session, cold_socket, "scheduler.history", scheduler_scope="global", task_workspace_root=str(repo_a), task_id=task_a.id)
        assert {r["id"] for r in cold_hist["data"]["runs"]} == {running_a["id"], run_fail.id, run_cancel.id}
    finally:
        phase_gate.set()
        for worker in list(scheduler._run_tasks.values()):
            if not worker.done():
                worker.cancel()
        if scheduler._run_tasks:
            await asyncio.gather(*scheduler._run_tasks.values(), return_exceptions=True)
        for sess in created_sessions:
            await drain_commands(sess)
            await sess.run_manager.shutdown_notification_wakes()
            sess.run_manager.close_durable_queue()


@pytest.mark.asyncio
async def test_scheduler_on_change_includes_main_root_heartbeat_when_session_mounted_on_existing_worktree(tmp_path, monkeypatch):
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "scheduled_tasks.json")
    repo_main = _init_git_repo(tmp_path / "repo-main")
    wt_existing = tmp_path / "worktrees" / "wt-existing"
    subprocess.run(["git", "-C", str(repo_main), "worktree", "add", "-b", "wt-existing", str(wt_existing)],
                   check=True, capture_output=True, text=True)
    wt_existing = wt_existing.resolve()

    repository = ConversationRepository(tmp_path / "conversations")
    conv_wt = repository.create_conversation(
        conversation_id="conv_existing_wt",
        workspace_root=str(wt_existing),
        execution_cwd=str(wt_existing),
        worktree_path=str(wt_existing),
        git_isolated=True,
    )
    manager = WebSocketManager()
    bootstrap = AppBootstrap(
        build_tool_registry=lambda: ToolRegistry(),
        create_session_llm=lambda *_args, **_kwargs: None,
        ws_manager=manager,
        on_mcp_status_change=lambda *_args, **_kwargs: asyncio.sleep(0),
    )
    scheduler = TaskScheduler()
    bootstrap.task_scheduler = scheduler
    socket = Socket()
    session = WebSocketSession(
        session_id="sess-existing-wt",
        websocket=socket,
        llm=None,
        artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts-wt"),
        tool_registry=ToolRegistry(),
        permission_checker=PermissionChecker(PermissionSettings(), wt_existing),
        config=AppConfig(llm=LLMSettings(api_key="fixture", model="test-model")),
        mcp_manager=None,
        ws_manager=manager,
    )
    session.conversation_repo = repository
    session.active_conversation_id = conv_wt.id
    session.session_lifecycle.workspace_root = wt_existing
    manager._sessions[session.session_id] = session

    try:
        # Heartbeat task lives on repo_main while session runs inside wt_existing.
        task = scheduler.add_task("Main root heartbeat", "Check existing worktree", "0 9 * * *",
                                  workspace_root=str(repo_main), conversation_id=conv_wt.id, kind="heartbeat")

        async def on_fire(_t, _r):
            return {
                "status": "completed",
                "workspace_root": str(repo_main),
                "execution_workspace_root": str(wt_existing),
                "conversation_id": conv_wt.id,
                "summary": "Existing worktree completed",
                "error": "",
            }

        scheduler._on_fire = on_fire
        scheduler.set_heartbeat_gate(lambda t, manual=False: None)

        run = scheduler.run_now(task.id, workspace_root=str(repo_main))
        assert run is not None
        await asyncio.wait_for(scheduler._run_tasks[run.id], timeout=2)
        socket.messages.clear()
        await bootstrap._broadcast_scheduled_task_state()
        await session.event_outbox.drain_delivery()

        assert any(m.get("type") == "scheduler.changed" for m in socket.messages)
        snapshots = [m for m in socket.messages if m.get("type") == "scheduler.list"]
        assert len(snapshots) == 1
        assert snapshots[0]["workspace_root"] == str(wt_existing)
        assert snapshots[0]["conversation_id"] == conv_wt.id
        assert [t["id"] for t in snapshots[0]["tasks"]] == [task.id]
        assert any(r["id"] == run.id and r["status"] == "completed" and r["result_summary"] == "Existing worktree completed"
                   for r in snapshots[0]["runs"])
    finally:
        await drain_commands(session)
        await session.run_manager.shutdown_notification_wakes()
        session.run_manager.close_durable_queue()
