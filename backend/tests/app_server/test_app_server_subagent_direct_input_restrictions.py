"""Batch 33 parity tests: turn/steer fallback ValueError & remaining ensure_direct_input_allowed sites.

Upstream references audited directly under /Volumes/D/MiniCode/.tmp/codex-src/codex-rs:
- codex-rs/app-server/src/request_processors/thread_input.rs:8-36
- codex-rs/app-server/src/request_processors/thread_processor.rs:2604 (`thread/compact/start`)
- codex-rs/app-server/src/request_processors/thread_processor.rs:2705 (`thread/shellCommand`)
- codex-rs/app-server/src/request_processors/thread_processor.rs:2740 (`thread/approveGuardianDeniedAction`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:191 (`thread/guardianReview`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:258 (`turn/settings/update`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:386 (`review/start`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:982 (`thread/settings/update`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:1036 (`thread/inject_items`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:1223
  (`prepare_realtime_conversation_thread`: start/appendAudio/appendText/appendSpeech/stop)
- codex-rs/app-server/src/request_processors/thread_goal_processor.rs:330
  (`state_db_for_materialized_thread` with `GoalAccess::Mutate`: goal/set, goal/clear)
- codex-rs/app-server/src/request_processors/mcp_processor.rs:788 (`mcpServer/tool/call`)
- codex-rs/app-server/src/request_processors/thread_queue_processor.rs:83,141,194,298-315
  (`thread/queue/add`, `thread/queue/update`, `thread/queue/start`)
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import ActiveTurn, AppServerService
from backend.conversations.repository import ConversationRepository

_DIRECT_INPUT_V2_ERROR = "direct app-server input is not allowed for multi-agent v2 sub-agents"
_DIRECT_INPUT_UNLOADED_ERROR = "direct app-server input is not allowed for unloaded spawned sub-agents"


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []
        self.after_callbacks: list[Any] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))

    def after_response(self, callback: Any) -> None:
        self.after_callbacks.append(callback)


def _isolate_settings_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", "file")
    monkeypatch.setenv("CODEX_CREDENTIALS_STORE", "file")


def _make_service(tmp_path: Path, *, mcp_manager: Any = None) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    repo = ConversationRepository(tmp_path / "conversations")
    return AppServerService(repository=repo, default_workspace=ws, mcp_manager=mcp_manager)


def _create_spawned_child(
    svc: AppServerService,
    *,
    multi_agent_version: str = "v2",
    title: str = "Spawned Child",
    ephemeral: bool = False,
    archived: bool = False,
    load: bool = True,
    with_runtime_version: bool = False,
) -> tuple[Any, Any]:
    parent = svc.repository.create_conversation(
        title="Parent",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
    )
    child = svc.repository.create_conversation(
        title=title,
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        parent_conversation_id=parent.id,
        thread_source="subAgentThreadSpawn",
        ephemeral=ephemeral,
        context_snapshot={"multi_agent_version": multi_agent_version},
    )
    if archived:
        svc.repository.set_archived(child.id, True)
    if load:
        svc._loaded_threads[child.id] = 60
    if with_runtime_version:
        svc.thread_runtime(svc._store_id(), child.id).multi_agent_version = multi_agent_version
    return parent, child


# ---------------------------------------------------------------------------
# 1. handle_turn_steer & _submit_thread_compact_start fallback ValueError -> INVALID_REQUEST
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_turn_steer_fallback_get_conversation_value_error_is_invalid_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    try:
        _, child = _create_spawned_child(svc, multi_agent_version="v2", load=True)
        active = ActiveTurn(
            thread_id=child.id,
            turn_id="turn-1",
            cancel_event=asyncio.Event(),
            cwd=svc.default_workspace,
        )
        active.turn_input_queue.begin_turn("turn-1")
        svc._active_turns[(child.id, "turn-1")] = active

        def failing_get(_cid: str) -> Any:
            raise ValueError("corrupted thread id on fallback")

        monkeypatch.setattr(svc.repository, "get_conversation", failing_get)
        with pytest.raises(JsonRpcError) as err:
            await svc.handle_turn_steer(
                {
                    "threadId": child.id,
                    "expectedTurnId": "turn-1",
                    "input": [{"type": "text", "text": "hello"}],
                },
                sess,  # type: ignore[arg-type]
            )
        assert err.value.code == INVALID_REQUEST
        assert err.value.message == "invalid thread id: corrupted thread id on fallback"
    finally:
        svc._active_turns.clear()
        await svc.shutdown()


@pytest.mark.asyncio
async def test_compact_start_fallback_get_conversation_value_error_is_invalid_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    try:
        _, child = _create_spawned_child(svc, multi_agent_version="v2", load=True)

        def failing_get(_cid: str) -> Any:
            raise ValueError("corrupted thread id on compact fallback")

        monkeypatch.setattr(svc.repository, "get_conversation", failing_get)
        with pytest.raises(JsonRpcError) as err:
            await svc._submit_thread_compact_start(
                {"threadId": child.id},
                sess,  # type: ignore[arg-type]
            )
        assert err.value.code == INVALID_REQUEST
        assert err.value.message == "invalid thread id: corrupted thread id on compact fallback"
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 2. thread_processor.rs:2604 (thread/compact/start), 2705 (thread/shellCommand),
#    2740 (thread/approveGuardianDeniedAction)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_compact_start_blocks_v2_subagent_before_load_config(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    try:
        _, child = _create_spawned_child(svc, multi_agent_version="v2", load=True)

        def fail_load_config(*_args: Any, **_kwargs: Any) -> Any:
            raise AssertionError("load_config must not run before _ensure_direct_input_allowed")

        monkeypatch.setattr("backend.app_server.service.load_config", fail_load_config)

        # Public RPC route: _submit_thread_compact_start (summary -> full fallback).
        with pytest.raises(JsonRpcError) as submit_err:
            await svc._submit_thread_compact_start({"threadId": child.id}, sess)  # type: ignore[arg-type]
        assert submit_err.value.code == INVALID_REQUEST
        assert submit_err.value.message == _DIRECT_INPUT_V2_ERROR
        assert sess.after_callbacks == []

        # Direct in-process handler: handle_thread_compact_start.
        with pytest.raises(JsonRpcError) as direct_err:
            await svc.handle_thread_compact_start({"threadId": child.id}, sess)  # type: ignore[arg-type]
        assert direct_err.value.code == INVALID_REQUEST
        assert direct_err.value.message == _DIRECT_INPUT_V2_ERROR
    finally:
        await svc.shutdown()


@pytest.mark.asyncio
async def test_thread_shell_command_validates_inputs_then_blocks_v2_subagent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    try:
        _, child = _create_spawned_child(svc, multi_agent_version="v2", load=True)

        # Upstream order: empty command and negative timeoutMs validate before direct-input guard.
        with pytest.raises(JsonRpcError) as empty_err:
            await svc.handle_thread_shell_command(
                {"threadId": child.id, "command": "   "},
                sess,  # type: ignore[arg-type]
            )
        assert empty_err.value.code == INVALID_REQUEST
        assert empty_err.value.message == "command must not be empty"

        with pytest.raises(JsonRpcError) as timeout_err:
            await svc.handle_thread_shell_command(
                {"threadId": child.id, "command": "echo hi", "timeoutMs": -5},
                sess,  # type: ignore[arg-type]
            )
        assert timeout_err.value.code == INVALID_PARAMS
        assert "non-negative" in timeout_err.value.message

        # Valid command + timeoutMs hits direct-input guard before shell execution / config load.
        def fail_load_stack(*_args: Any, **_kwargs: Any) -> Any:
            raise AssertionError("load_config_layer_stack must not run before _ensure_direct_input_allowed")

        monkeypatch.setattr("backend.app_server.service.load_config_layer_stack", fail_load_stack)
        with pytest.raises(JsonRpcError) as guard_err:
            await svc.handle_thread_shell_command(
                {"threadId": child.id, "command": "echo hi", "timeoutMs": 0},
                sess,  # type: ignore[arg-type]
            )
        assert guard_err.value.code == INVALID_REQUEST
        assert guard_err.value.message == _DIRECT_INPUT_V2_ERROR
    finally:
        await svc.shutdown()


@pytest.mark.asyncio
async def test_thread_approve_guardian_denied_action_validates_event_then_blocks_v2_subagent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    try:
        _, child = _create_spawned_child(svc, multi_agent_version="v2", load=True)

        # Invalid event fails before direct-input guard (thread_processor.rs:2737-2740).
        with pytest.raises(JsonRpcError) as bad_event:
            await svc.handle_thread_approve_guardian_denied_action(
                {"threadId": child.id, "event": {}},
                sess,  # type: ignore[arg-type]
            )
        assert bad_event.value.code == INVALID_PARAMS

        # Valid event shape fails direct-input guard before review ledger lookup.
        valid_event = {
            "id": "rev-1",
            "turnId": "turn-1",
            "targetItemId": "item-1",
            "status": "denied",
            "decisionSource": "automated",
            "action": {"type": "command", "command": "echo hi", "cwd": str(svc.default_workspace)},
        }
        with pytest.raises(JsonRpcError) as guard_err:
            await svc.handle_thread_approve_guardian_denied_action(
                {"threadId": child.id, "event": valid_event},
                sess,  # type: ignore[arg-type]
            )
        assert guard_err.value.code == INVALID_REQUEST
        assert guard_err.value.message == _DIRECT_INPUT_V2_ERROR
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 3. turn_processor.rs:191, 258, 386, 982, 1036, 1223
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_turn_processor_direct_input_guards_block_v2_subagent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    try:
        _, child = _create_spawned_child(svc, multi_agent_version="v2", load=True)

        def fail_load_config(*_args: Any, **_kwargs: Any) -> Any:
            raise AssertionError("load_config must not run before _ensure_direct_input_allowed")

        monkeypatch.setattr("backend.app_server.service.load_config", fail_load_config)
        monkeypatch.setattr("backend.app_server.extended_handlers.load_config", fail_load_config)

        # thread/guardianReview (turn_processor.rs:191): before active-turn check & load_config.
        active = ActiveTurn(
            thread_id=child.id,
            turn_id="turn-busy",
            cancel_event=asyncio.Event(),
            cwd=svc.default_workspace,
        )
        svc._active_turns[(child.id, "turn-busy")] = active
        try:
            with pytest.raises(JsonRpcError) as guardian_err:
                await svc.handle_thread_guardian_review({"threadId": child.id}, sess)  # type: ignore[arg-type]
            assert guardian_err.value.code == INVALID_REQUEST
            assert guardian_err.value.message == _DIRECT_INPUT_V2_ERROR
        finally:
            svc._active_turns.clear()

        # turn/settings/update (turn_processor.rs:258): before turnId validation.
        with pytest.raises(JsonRpcError) as turn_settings_err:
            await svc.handle_turn_settings_update({"threadId": child.id}, sess)  # type: ignore[arg-type]
        assert turn_settings_err.value.code == INVALID_REQUEST
        assert turn_settings_err.value.message == _DIRECT_INPUT_V2_ERROR

        # review/start (turn_processor.rs:386): before review target validation.
        with pytest.raises(JsonRpcError) as review_err:
            await svc.handle_review_start({"threadId": child.id, "target": {}}, sess)  # type: ignore[arg-type]
        assert review_err.value.code == INVALID_REQUEST
        assert review_err.value.message == _DIRECT_INPUT_V2_ERROR

        # thread/settings/update (turn_processor.rs:982): before permission/policy validation.
        with pytest.raises(JsonRpcError) as thread_settings_err:
            await svc.handle_thread_settings_update(
                {"threadId": child.id, "permissions": "not-valid-mode", "sandboxPolicy": {"type": "dangerFullAccess"}},
                sess,  # type: ignore[arg-type]
            )
        assert thread_settings_err.value.code == INVALID_REQUEST
        assert thread_settings_err.value.message == _DIRECT_INPUT_V2_ERROR

        # thread/inject_items (turn_processor.rs:1036): before items empty check.
        with pytest.raises(JsonRpcError) as inject_err:
            await svc.handle_thread_inject_items({"threadId": child.id, "items": []}, sess)  # type: ignore[arg-type]
        assert inject_err.value.code == INVALID_REQUEST
        assert inject_err.value.message == _DIRECT_INPUT_V2_ERROR
    finally:
        await svc.shutdown()


@pytest.mark.asyncio
async def test_realtime_handlers_guard_v2_subagent_and_leave_read_only_open(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    try:
        _, child = _create_spawned_child(svc, multi_agent_version="v2", load=True)
        closed: list[bool] = []

        class _StubRealtime:
            active = True
            started = True
            connection = SimpleNamespace(session_id="rt-1", version="v1")

            async def aclose(self) -> None:
                closed.append(True)

        svc.thread_runtime(svc._store_id(), child.id).realtime_runtime = _StubRealtime()

        for method, params in (
            (svc.handle_thread_realtime_start, {"threadId": child.id}),
            (svc.handle_thread_realtime_append_audio, {"threadId": child.id}),
            (svc.handle_thread_realtime_append_text, {"threadId": child.id}),
            (svc.handle_thread_realtime_append_speech, {"threadId": child.id}),
            (svc.handle_thread_realtime_stop, {"threadId": child.id}),
        ):
            with pytest.raises(JsonRpcError) as err:
                await method(params, sess)  # type: ignore[arg-type]
            assert err.value.code == INVALID_REQUEST
            assert err.value.message == _DIRECT_INPUT_V2_ERROR

        assert closed == []

        # Read-only endpoints do not call ensure_direct_input_allowed upstream.
        status_res = await svc.handle_thread_realtime_status({"threadId": child.id}, sess)  # type: ignore[arg-type]
        assert isinstance(status_res, dict)
        voices_res = await svc.handle_thread_realtime_list_voices({}, sess)  # type: ignore[arg-type]
        assert isinstance(voices_res, dict)
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 4. thread_goal_processor.rs:330 (goal/set, goal/clear; goal/get remains readable)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_goal_mutations_block_v2_subagent_before_ephemeral_and_archived(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    try:
        _, child = _create_spawned_child(
            svc,
            multi_agent_version="v2",
            ephemeral=True,
            archived=True,
            load=True,
        )

        with pytest.raises(JsonRpcError) as set_err:
            await svc.handle_thread_goal_set(
                {"threadId": child.id, "objective": "do work"},
                sess,  # type: ignore[arg-type]
            )
        assert set_err.value.code == INVALID_REQUEST
        assert set_err.value.message == _DIRECT_INPUT_V2_ERROR

        with pytest.raises(JsonRpcError) as clear_err:
            await svc.handle_thread_goal_clear({"threadId": child.id}, sess)  # type: ignore[arg-type]
        assert clear_err.value.code == INVALID_REQUEST
        assert clear_err.value.message == _DIRECT_INPUT_V2_ERROR

        # GoalAccess::Read (thread/goal/get) does NOT call ensure_direct_input_allowed upstream;
        # ephemeral child fails with persistence error rather than direct-input error.
        with pytest.raises(JsonRpcError) as get_err:
            await svc.handle_thread_goal_get({"threadId": child.id}, sess)  # type: ignore[arg-type]
        assert get_err.value.message != _DIRECT_INPUT_V2_ERROR
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 5. mcp_processor.rs:788 (mcpServer/tool/call)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_mcp_tool_call_blocks_persisted_v2_subagent_and_allows_non_persisted_or_v1(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    calls: list[tuple[str, dict[str, Any], Any]] = []

    class _StubToolClient:
        async def call_tool(
            self,
            name: str,
            args: dict[str, Any],
            request_meta: dict[str, Any] | None = None,
        ) -> dict[str, Any]:
            calls.append((name, args, request_meta))
            return {"content": [{"type": "text", "text": "ok"}], "isError": False}

    mgr = SimpleNamespace(get_client=lambda name: _StubToolClient() if name == "demo" else None)
    svc = _make_service(tmp_path, mcp_manager=mgr)
    sess = _DummySession()
    try:
        _, v2_child = _create_spawned_child(svc, multi_agent_version="v2", load=True)
        _, v1_child = _create_spawned_child(svc, multi_agent_version="v1", load=True)

        with pytest.raises(JsonRpcError) as v2_err:
            await svc.handle_mcp_tool_call(
                {"server": "demo", "tool": "ping", "threadId": v2_child.id},
                sess,  # type: ignore[arg-type]
            )
        assert v2_err.value.code == INVALID_REQUEST
        assert v2_err.value.message == _DIRECT_INPUT_V2_ERROR
        assert calls == []

        # v1 sub-agent is allowed.
        await svc.handle_mcp_tool_call(
            {"server": "demo", "tool": "ping", "threadId": v1_child.id},
            sess,  # type: ignore[arg-type]
        )
        assert calls[-1] == ("ping", {}, {"threadId": v1_child.id})

        # Synthetic non-persisted threadId remains compatible with batch 7 metadata tests.
        await svc.handle_mcp_tool_call(
            {"server": "demo", "tool": "ping", "threadId": "tid-synthetic"},
            sess,  # type: ignore[arg-type]
        )
        assert calls[-1] == ("ping", {}, {"threadId": "tid-synthetic"})
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 6. thread_queue_processor.rs:83, 141, 194, 298-315 (add/update/start)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_queue_direct_input_guards_loaded_and_unloaded_subagents(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    try:
        _, unloaded_v1 = _create_spawned_child(svc, multi_agent_version="v1", load=False)
        _, unloaded_v2 = _create_spawned_child(svc, multi_agent_version="v2", load=False)
        _, loaded_v2 = _create_spawned_child(svc, multi_agent_version="v2", load=True)
        _, loaded_v1 = _create_spawned_child(svc, multi_agent_version="v1", load=True)

        # Unloaded spawned sub-agents (both v1 and v2) return DIRECT_INPUT_TO_UNLOADED_SUBAGENT_ERROR.
        for child in (unloaded_v1, unloaded_v2):
            with pytest.raises(JsonRpcError) as add_err:
                await svc.handle_thread_queue_add(
                    {
                        "threadId": child.id,
                        "clientUserMessageId": "m1",
                        "input": [{"type": "text", "text": "queued"}],
                    },
                    sess,  # type: ignore[arg-type]
                )
            assert add_err.value.code == INVALID_REQUEST
            assert add_err.value.message == _DIRECT_INPUT_UNLOADED_ERROR

            with pytest.raises(JsonRpcError) as upd_err:
                await svc.handle_thread_queue_update(
                    {
                        "threadId": child.id,
                        "queuedSubmissionId": "q_1",
                        "input": [{"type": "text", "text": "updated"}],
                    },
                    sess,  # type: ignore[arg-type]
                )
            assert upd_err.value.code == INVALID_REQUEST
            assert upd_err.value.message == _DIRECT_INPUT_UNLOADED_ERROR

            with pytest.raises(JsonRpcError) as start_err:
                await svc.handle_thread_queue_start(
                    {"threadId": child.id},
                    sess,  # type: ignore[arg-type]
                )
            assert start_err.value.code == INVALID_REQUEST
            assert start_err.value.message == _DIRECT_INPUT_UNLOADED_ERROR

        # Loaded v2 spawned sub-agent returns DIRECT_INPUT_TO_MULTI_AGENT_V2_SUBAGENT_ERROR.
        with pytest.raises(JsonRpcError) as v2_add:
            await svc.handle_thread_queue_add(
                {
                    "threadId": loaded_v2.id,
                    "clientUserMessageId": "m2",
                    "input": [{"type": "text", "text": "queued"}],
                },
                sess,  # type: ignore[arg-type]
            )
        assert v2_add.value.code == INVALID_REQUEST
        assert v2_add.value.message == _DIRECT_INPUT_V2_ERROR

        with pytest.raises(JsonRpcError) as v2_upd:
            await svc.handle_thread_queue_update(
                {
                    "threadId": loaded_v2.id,
                    "queuedSubmissionId": "q_2",
                    "input": [{"type": "text", "text": "updated"}],
                },
                sess,  # type: ignore[arg-type]
            )
        assert v2_upd.value.code == INVALID_REQUEST
        assert v2_upd.value.message == _DIRECT_INPUT_V2_ERROR

        with pytest.raises(JsonRpcError) as v2_start:
            await svc.handle_thread_queue_start(
                {"threadId": loaded_v2.id},
                sess,  # type: ignore[arg-type]
            )
        assert v2_start.value.code == INVALID_REQUEST
        assert v2_start.value.message == _DIRECT_INPUT_V2_ERROR

        # Non-guarded queue operations (list, delete, reorder) remain accessible on v2 sub-agents.
        listed = await svc.handle_thread_queue_list({"threadId": loaded_v2.id}, sess)  # type: ignore[arg-type]
        assert listed["data"] == []
        deleted = await svc.handle_thread_queue_delete(
            {"threadId": loaded_v2.id, "queuedSubmissionId": "missing"},
            sess,  # type: ignore[arg-type]
        )
        assert deleted == {"deleted": False}
        reordered = await svc.handle_thread_queue_reorder(
            {"threadId": loaded_v2.id, "queuedSubmissionIds": []},
            sess,  # type: ignore[arg-type]
        )
        assert reordered["threadId"] == loaded_v2.id

        # Loaded v1 spawned sub-agent is allowed to add & update queued submissions.
        added = await svc.handle_thread_queue_add(
            {
                "threadId": loaded_v1.id,
                "clientUserMessageId": "m-v1",
                "input": [{"type": "text", "text": "v1 queued"}],
            },
            sess,  # type: ignore[arg-type]
        )
        qid = added["queuedSubmission"]["id"]
        updated = await svc.handle_thread_queue_update(
            {
                "threadId": loaded_v1.id,
                "queuedSubmissionId": qid,
                "input": [{"type": "text", "text": "v1 updated"}],
            },
            sess,  # type: ignore[arg-type]
        )
        assert updated["queuedSubmission"]["text"] == "v1 updated"
    finally:
        await svc.shutdown()
