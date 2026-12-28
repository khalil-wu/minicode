"""Batch 17 parity tests for AppServerService thread/list, turn/start, turn/interrupt, and turn/steer.

Cross-checked against codex-rs app-server/src/request_processors/:
1. `thread/list` `projectId` validation (thread_processor.rs:2798-2816):
   - Empty `projectId` (`""`) returns INVALID_PARAMS "projectId must not be empty".
   - Whitespace-only (`"   "`), missing, or deleted `projectId` returns INVALID_PARAMS
     "project not found: <id>" (raw `.is_empty()` aligned in Batch 20 W7).
   - `projectId: null` filters unassigned threads without calling project lookup.
   - Valid `projectId` (by id or path) filters matching threads (whether bound by
     project path or project id).
   - Project-store read failure returns INTERNAL_ERROR "failed to read project: <err>".
2. `turn/start` `toolOutput` + nonempty `input` (turn_processor.rs:562-571):
   - Exact INVALID_REQUEST message "`toolOutput` cannot be combined with nonempty `input`".
   - Empty `toolOutput.name` retains exact "`toolOutput.name` must not be empty".
3. `turn/interrupt` terminal-turn race (turn_processor.rs:1478-1522,
   thread_state.rs:128-131, 258-262, bespoke_event_handling.rs:1637-1649):
   - Interrupting a just-completed turn (including while `turn/completed` delivery
     is pending) returns INVALID_REQUEST "no active turn to interrupt".
   - Interrupting an old terminal turn while a new turn is active returns
     INVALID_REQUEST "expected active turn id <old> but found <new>".
   - Concurrent interrupts racing against a finalizing turn register in
     `_pending_interrupts`, drain cleanly on `_record_terminal_turn`, and return `{}`.
   - Stale `_record_terminal_turn` for another turn id does not wake the live waiter.
   - Target still in `_active_turns` with `completed_event` set or `task.done()`
     returns INVALID_REQUEST "no active turn to interrupt".
   - Interrupt submission failure removes the waiter and returns INTERNAL_ERROR
     "failed to interrupt turn: ..." / "failed to interrupt startup: ...".
   - Startup interrupts (`turnId: ""`) do not enqueue into `_pending_interrupts`.
4. `turn/steer` & `turn/start` `outputSchema` mismatch
   (core/src/session/turn_input.rs:1000-1006, turn_processor.rs:730-738, 1193-1197):
   - `turn/steer` mismatched schema (different value, active schema is None, or
     JSON bool vs int distinction) returns INVALID_REQUEST
     "active turn uses a different output schema" with data=None and does not enqueue.
   - `turn/steer` matching schema with different dict key order, or omitted/null
     outputSchema, succeeds and enqueues.
   - `turn/steer` non-object outputSchema returns INVALID_PARAMS.
   - `turn/start` steering a steerable active turn with mismatched outputSchema
     returns INTERNAL_ERROR "failed to submit turn input: ActiveTurnOutputSchemaMismatch".
"""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import ActiveTurn, AppServerService, _THREAD_COORDINATOR
from backend.app_server.turn_bridge import validate_and_normalize_tool_output
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.workspace.recent_projects import RecentProjectStore


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))

    def after_response(self, cb: Any) -> None:
        return None


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    project_store = RecentProjectStore(tmp_path / "recent_projects.json")
    return AppServerService(
        repository=ConversationRepository(tmp_path / "repo"),
        default_workspace=ws,
        project_store=project_store,
    )


def _seed_thread(
    svc: AppServerService,
    *,
    title: str = "batch17",
    project_id: str | None = None,
) -> Any:
    rec = svc.repository.create_conversation(
        title=title,
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
    )
    if project_id is not None:
        rec.project_id = project_id
        svc.repository.save_conversation(rec)
    return rec


def _register_active_turn(
    svc: AppServerService,
    tid: str,
    turn_id: str,
    *,
    output_schema: dict[str, Any] | None = None,
    task: asyncio.Task[None] | None = None,
    finalizing: bool = False,
) -> ActiveTurn:
    active = ActiveTurn(
        thread_id=tid,
        turn_id=turn_id,
        cancel_event=asyncio.Event(),
        task=task,
        cwd=svc.default_workspace,
        output_schema=output_schema,
        finalizing=finalizing,
    )
    active.turn_input_queue.begin_turn(turn_id)
    svc._active_turns[(tid, turn_id)] = active
    err = _THREAD_COORDINATOR.try_register_turn(svc._store_id(), tid, active)
    assert err is None, f"unexpected coordinator register error: {err}"
    svc._loaded_threads[tid] = 60
    return active


# ---------------------------------------------------------------------------
# 1. thread/list projectId validation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_list_project_id_validation_and_filtering(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    # Empty projectId -> exact upstream INVALID_PARAMS message (raw .is_empty(), no trim).
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_list({"projectId": ""}, sess)
    assert exc.value.code == INVALID_PARAMS
    assert exc.value.message == "projectId must not be empty"

    # Whitespace-only projectId is not empty in Rust (raw .is_empty()) -> project lookup fails.
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_list({"projectId": "   "}, sess)
    assert exc.value.code == INVALID_PARAMS
    assert exc.value.message == "project not found:    "

    # Non-string projectId -> INVALID_PARAMS
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_list({"projectId": 123}, sess)
    assert exc.value.code == INVALID_PARAMS

    # Missing projectId -> exact upstream INVALID_PARAMS message (even with 0 threads)
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_list({"projectId": "proj_missing"}, sess)
    assert exc.value.code == INVALID_PARAMS
    assert exc.value.message == "project not found: proj_missing"

    # Create two real projects and threads bound by path vs id, plus an unassigned thread.
    root_a = tmp_path / "proj_a"
    root_b = tmp_path / "proj_b"
    root_a.mkdir()
    root_b.mkdir()
    proj_a = (await svc.handle_project_create({"name": "Alpha", "roots": [str(root_a)]}, sess))["project"]
    proj_b = (await svc.handle_project_create({"name": "Beta", "roots": [str(root_b)]}, sess))["project"]

    t_a_by_path = _seed_thread(svc, title="alpha-path", project_id=proj_a["path"])
    t_a_by_id = _seed_thread(svc, title="alpha-id", project_id=proj_a["id"])
    t_b = _seed_thread(svc, title="beta", project_id=proj_b["path"])
    t_unassigned = _seed_thread(svc, title="unassigned", project_id=None)

    # Filter by valid projectId (proj_...) matches both path-bound and id-bound threads.
    res_a = await svc.handle_thread_list({"projectId": proj_a["id"]}, sess)
    assert {row["id"] for row in res_a["data"]} == {t_a_by_path.id, t_a_by_id.id}

    # Filter by valid project path also matches both.
    res_a_path = await svc.handle_thread_list({"projectId": proj_a["path"]}, sess)
    assert {row["id"] for row in res_a_path["data"]} == {t_a_by_path.id, t_a_by_id.id}

    # Filter by null matches only unassigned threads and skips project existence lookup.
    res_none = await svc.handle_thread_list({"projectId": None}, sess)
    assert {row["id"] for row in res_none["data"]} == {t_unassigned.id}
    assert t_b.id not in {row["id"] for row in res_none["data"]}

    # Deleting project_b makes thread/list reject its old id.
    await svc.handle_project_delete({"projectId": proj_b["id"]}, sess)
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_list({"projectId": proj_b["id"]}, sess)
    assert exc.value.code == INVALID_PARAMS
    assert exc.value.message == f"project not found: {proj_b['id']}"


@pytest.mark.asyncio
async def test_thread_list_project_read_failure_returns_internal_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    def _boom(_project_id: str) -> Any:
        raise OSError("disk offline")

    monkeypatch.setattr(svc, "_find_project_by_id", _boom)
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_list({"projectId": "proj_any"}, sess)
    assert exc.value.code == INTERNAL_ERROR
    assert exc.value.message == "failed to read project: disk offline"


# ---------------------------------------------------------------------------
# 2. turn/start toolOutput + nonempty input exact wording
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_turn_start_tool_output_with_nonempty_input_exact_wording(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)
    tid = rec.id

    with pytest.raises(ValueError) as vexc:
        validate_and_normalize_tool_output(
            {"name": "lookup", "output": "ok"},
            has_non_empty_input=True,
        )
    assert str(vexc.value) == "`toolOutput` cannot be combined with nonempty `input`"

    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_turn_start(
            {
                "threadId": tid,
                "input": [{"type": "text", "text": "hello"}],
                "toolOutput": {"name": "lookup", "output": "ok"},
            },
            sess,
        )
    assert exc.value.code == INVALID_REQUEST
    assert exc.value.message == "`toolOutput` cannot be combined with nonempty `input`"

    # Empty input + empty toolOutput.name keeps exact upstream message (turn_processor.rs:568).
    with pytest.raises(JsonRpcError) as name_exc:
        await svc.handle_turn_start(
            {
                "threadId": tid,
                "input": [],
                "toolOutput": {"name": "", "output": "ok"},
            },
            sess,
        )
    assert name_exc.value.code == INVALID_REQUEST
    assert name_exc.value.message == "`toolOutput.name` must not be empty"


# ---------------------------------------------------------------------------
# 3. turn/interrupt terminal-turn race & pending_interrupts
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_turn_interrupt_after_terminal_release_returns_no_active_turn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    svc._sessions.add(sess)
    rec = _seed_thread(svc)
    tid = rec.id

    active1 = _register_active_turn(svc, tid, "turn-1")
    svc._release_registered_turn(active1)
    assert svc._last_terminal_turn_id[tid] == "turn-1"

    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_turn_interrupt({"threadId": tid, "turnId": "turn-1"}, sess)
    assert exc.value.code == INVALID_REQUEST
    assert exc.value.message == "no active turn to interrupt"

    # Once a new turn starts, interrupting the old terminal turn reports mismatch.
    active2 = _register_active_turn(svc, tid, "turn-2")
    try:
        with pytest.raises(JsonRpcError) as mismatch:
            await svc.handle_turn_interrupt({"threadId": tid, "turnId": "turn-1"}, sess)
        assert mismatch.value.code == INVALID_REQUEST
        assert mismatch.value.message == "expected active turn id turn-1 but found turn-2"
    finally:
        svc._release_registered_turn(active2)


@pytest.mark.asyncio
async def test_turn_interrupt_racing_completing_turn_drains_pending_interrupts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)
    tid = rec.id

    gate = asyncio.Event()

    async def _finishing_runner() -> None:
        await gate.wait()

    task = asyncio.create_task(_finishing_runner())
    # finalizing=True simulates a turn finishing naturally as turn/interrupt arrives.
    active = _register_active_turn(svc, tid, "turn-race", task=task, finalizing=True)

    call1 = asyncio.create_task(svc.handle_turn_interrupt({"threadId": tid, "turnId": "turn-race"}, sess))
    call2 = asyncio.create_task(svc.handle_turn_interrupt({"threadId": tid, "turnId": "turn-race"}, sess))
    await asyncio.sleep(0.02)

    assert len(svc._pending_interrupts.get(tid, [])) == 2
    assert active.interrupt_requested is True
    assert active.cancel_event.is_set()
    # Finalizing turn was NOT force-cancelled mid-cleanup.
    assert not task.done()

    # Stale completion for a different turn id must NOT wake the live waiters.
    svc._record_terminal_turn(tid, "turn-stale")
    assert len(svc._pending_interrupts.get(tid, [])) == 2
    assert all(not w.done() for _, w in svc._pending_interrupts[tid])

    # Now the turn finishes naturally and releases.
    gate.set()
    await task
    active.completed_event.set()
    svc._release_registered_turn(active)

    assert await call1 == {}
    assert await call2 == {}
    assert tid not in svc._pending_interrupts
    assert svc._last_terminal_turn_id[tid] == "turn-race"

    # A subsequent late interrupt sees the terminal turn and rejects cleanly.
    with pytest.raises(JsonRpcError) as late:
        await svc.handle_turn_interrupt({"threadId": tid, "turnId": "turn-race"}, sess)
    assert late.value.code == INVALID_REQUEST
    assert late.value.message == "no active turn to interrupt"


@pytest.mark.asyncio
async def test_turn_interrupt_snapshot_already_terminal_and_submit_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)
    tid = rec.id

    # Target still in _active_turns with completed_event already set -> reject cleanly.
    active = _register_active_turn(svc, tid, "turn-done-ev")
    active.completed_event.set()
    try:
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_turn_interrupt({"threadId": tid, "turnId": "turn-done-ev"}, sess)
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == "no active turn to interrupt"
        assert tid not in svc._pending_interrupts
    finally:
        svc._release_registered_turn(active)

    # Target still in _active_turns with task.done() True -> reject cleanly.
    done_task = asyncio.create_task(asyncio.sleep(0))
    await done_task
    active_task = _register_active_turn(svc, tid, "turn-done-task", task=done_task)
    try:
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_turn_interrupt({"threadId": tid, "turnId": "turn-done-task"}, sess)
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == "no active turn to interrupt"
    finally:
        svc._release_registered_turn(active_task)

    # Submission error removes pending waiter and wraps as INTERNAL_ERROR with exact prefix.
    active_err = _register_active_turn(svc, tid, "turn-err")

    async def _fail_interrupt(*_args: Any, **_kwargs: Any) -> None:
        raise RuntimeError("pipe closed")

    monkeypatch.setattr(svc, "_interrupt_active_turns", _fail_interrupt)
    try:
        with pytest.raises(JsonRpcError) as err_exc:
            await svc.handle_turn_interrupt({"threadId": tid, "turnId": "turn-err"}, sess)
        assert err_exc.value.code == INTERNAL_ERROR
        assert err_exc.value.message == "failed to interrupt turn: pipe closed"
        assert tid not in svc._pending_interrupts

        # Startup interrupt does not register pending_interrupts and uses "startup" label.
        with pytest.raises(JsonRpcError) as startup_exc:
            await svc.handle_turn_interrupt({"threadId": tid, "turnId": ""}, sess)
        assert startup_exc.value.code == INTERNAL_ERROR
        assert startup_exc.value.message == "failed to interrupt startup: pipe closed"
        assert tid not in svc._pending_interrupts
    finally:
        svc._release_registered_turn(active_err)


# ---------------------------------------------------------------------------
# 4. turn/steer & turn/start outputSchema mismatch
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_turn_steer_and_start_output_schema_mismatch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)
    tid = rec.id

    schema_a = {
        "type": "object",
        "properties": {"answer": {"type": "string"}, "ok": {"const": True}},
        "required": ["answer"],
    }
    schema_a_reordered = {
        "required": ["answer"],
        "properties": {"ok": {"const": True}, "answer": {"type": "string"}},
        "type": "object",
    }
    schema_bool_vs_int = {
        "type": "object",
        "properties": {"answer": {"type": "string"}, "ok": {"const": 1}},
        "required": ["answer"],
    }
    schema_b = {"type": "object", "properties": {"count": {"type": "integer"}}}

    active = _register_active_turn(svc, tid, "turn-schema", output_schema=schema_a)
    try:
        # Different schema on turn/steer -> exact upstream INVALID_REQUEST, data=None, not enqueued.
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_turn_steer(
                {
                    "threadId": tid,
                    "expectedTurnId": "turn-schema",
                    "input": [{"type": "text", "text": "steer-diff"}],
                    "outputSchema": schema_b,
                },
                sess,
            )
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == "active turn uses a different output schema"
        assert exc.value.data is None
        assert active.steer_queue == []

        # JSON bool vs int mismatch (serde_json::Value semantics).
        with pytest.raises(JsonRpcError) as bi_exc:
            await svc.handle_turn_steer(
                {
                    "threadId": tid,
                    "expectedTurnId": "turn-schema",
                    "input": [{"type": "text", "text": "steer-bool-int"}],
                    "outputSchema": schema_bool_vs_int,
                },
                sess,
            )
        assert bi_exc.value.code == INVALID_REQUEST
        assert bi_exc.value.message == "active turn uses a different output schema"
        assert active.steer_queue == []

        # Non-object outputSchema -> INVALID_PARAMS.
        with pytest.raises(JsonRpcError) as bad_exc:
            await svc.handle_turn_steer(
                {
                    "threadId": tid,
                    "expectedTurnId": "turn-schema",
                    "input": [{"type": "text", "text": "steer-bad"}],
                    "outputSchema": "not-a-schema",
                },
                sess,
            )
        assert bad_exc.value.code == INVALID_PARAMS

        # Same JSON schema with different dict key order succeeds.
        res_same = await svc.handle_turn_steer(
            {
                "threadId": tid,
                "expectedTurnId": "turn-schema",
                "input": [{"type": "text", "text": "steer-reordered"}],
                "outputSchema": schema_a_reordered,
            },
            sess,
        )
        assert res_same == {"turnId": "turn-schema"}
        assert active.steer_queue == ["steer-reordered"]

        # Omitted outputSchema succeeds against a schema-constrained active turn.
        res_omitted = await svc.handle_turn_steer(
            {
                "threadId": tid,
                "expectedTurnId": "turn-schema",
                "input": [{"type": "text", "text": "steer-omitted"}],
            },
            sess,
        )
        assert res_omitted == {"turnId": "turn-schema"}
        assert active.steer_queue == ["steer-reordered", "steer-omitted"]

        # turn/start steering a steerable active turn with mismatched outputSchema
        # returns INTERNAL_ERROR matching turn_processor.rs:730-738.
        with pytest.raises(JsonRpcError) as start_exc:
            await svc.handle_turn_start(
                {
                    "threadId": tid,
                    "input": [{"type": "text", "text": "start-diff"}],
                    "outputSchema": schema_b,
                },
                sess,
            )
        assert start_exc.value.code == INTERNAL_ERROR
        assert start_exc.value.message == "failed to submit turn input: ActiveTurnOutputSchemaMismatch"
        assert active.steer_queue == ["steer-reordered", "steer-omitted"]

        # turn/start with reordered matching schema steers cleanly.
        res_start_same = await svc.handle_turn_start(
            {
                "threadId": tid,
                "input": [{"type": "text", "text": "start-reordered"}],
                "outputSchema": schema_a_reordered,
            },
            sess,
        )
        assert res_start_same["turn"]["id"] == "turn-schema"
        assert active.steer_queue == ["steer-reordered", "steer-omitted", "start-reordered"]
    finally:
        svc._release_registered_turn(active)

    # Active turn with output_schema=None rejects turn/steer that requires a schema.
    active_none = _register_active_turn(svc, tid, "turn-no-schema", output_schema=None)
    try:
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_turn_steer(
                {
                    "threadId": tid,
                    "expectedTurnId": "turn-no-schema",
                    "input": [{"type": "text", "text": "steer-requires"}],
                    "outputSchema": schema_b,
                },
                sess,
            )
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == "active turn uses a different output schema"
        assert active_none.steer_queue == []
    finally:
        svc._release_registered_turn(active_none)
