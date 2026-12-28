"""Batch 32 parity tests for rollback/revert ValueError, fork check order, and direct-input guards.

Upstream references:
- codex-rs/app-server/src/request_processors/thread_processor.rs:5318-5405
  (`thread/fork` validation ordering including `sandbox`+`permissions` before
   `experimentalPredictionMode` path/turn cutoff and before `read_stored_thread_for_resume`)
- codex-rs/app-server/src/request_processors/thread_processor.rs:2274-2285
  and thread_input.rs:8-36 (`thread/revert` direct-input guard; `thread/rollback`
  is removed upstream — README.md:553-560 — and aligned locally with `thread/revert`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:556-561
  (`turn/start` calls `ensure_direct_input_allowed` before `check_thread_model_provider`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:1083-1091
  (`turn/steer` calls `ensure_direct_input_allowed` before `check_thread_model_provider`
   and `expectedTurnId` validation)
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository

_DIRECT_INPUT_ERROR = "direct app-server input is not allowed for multi-agent v2 sub-agents"


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


def _isolate_settings_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", "file")
    monkeypatch.setenv("CODEX_CREDENTIALS_STORE", "file")


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    repo = ConversationRepository(tmp_path / "conversations")
    return AppServerService(repository=repo, default_workspace=ws)


# ---------------------------------------------------------------------------
# 1. thread/rollback and thread/revert catch ValueError -> INVALID_REQUEST
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_rollback_invalid_thread_id_raises_invalid_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    try:
        for bad_id in (
            "11111111-2222-3333-4444-555555555555",
            "bad/id",
            "x:evil",
            "../escape",
        ):
            with pytest.raises(JsonRpcError) as err:
                await svc.handle_thread_rollback(
                    {"threadId": bad_id, "numTurns": 1},
                    sess,  # type: ignore[arg-type]
                )
            assert err.value.code == INVALID_REQUEST
            assert err.value.message.startswith("invalid thread id:")
            assert err.value.data == {"codexErrorInfo": "threadRollbackFailed"}

        # Also cover the second get_conversation re-read after acquiring the query guard.
        parent = svc.repository.create_conversation(
            title="Rollback Re-read",
            workspace_root=str(svc.default_workspace),
            execution_cwd=str(svc.default_workspace),
        )
        orig_get = svc.repository.get_conversation
        calls = 0

        def flaky_get(cid: str) -> Any:
            nonlocal calls
            calls += 1
            if calls == 2:
                raise ValueError("corrupted id on re-read")
            return orig_get(cid)

        monkeypatch.setattr(svc.repository, "get_conversation", flaky_get)
        with pytest.raises(JsonRpcError) as reread_err:
            await svc.handle_thread_rollback(
                {"threadId": parent.id, "numTurns": 1},
                sess,  # type: ignore[arg-type]
            )
        assert calls == 2
        assert reread_err.value.code == INVALID_REQUEST
        assert reread_err.value.message == "invalid thread id: corrupted id on re-read"
        assert reread_err.value.data == {"codexErrorInfo": "threadRollbackFailed"}
    finally:
        await svc.shutdown()


@pytest.mark.asyncio
async def test_thread_revert_invalid_thread_id_raises_invalid_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    try:
        for bad_id in (
            "11111111-2222-3333-4444-555555555555",
            "bad/id",
            "x:evil",
            "../escape",
        ):
            with pytest.raises(JsonRpcError) as err:
                await svc.handle_thread_revert(
                    {"threadId": bad_id, "beforeTurnId": "turn-1"},
                    sess,  # type: ignore[arg-type]
                )
            assert err.value.code == INVALID_REQUEST
            assert err.value.message.startswith("invalid thread id:")

        # Also cover the second get_conversation re-read after drain/guard acquisition.
        parent = svc.repository.create_conversation(
            title="Revert Re-read",
            workspace_root=str(svc.default_workspace),
            execution_cwd=str(svc.default_workspace),
        )
        orig_get = svc.repository.get_conversation
        calls = 0

        def flaky_get(cid: str) -> Any:
            nonlocal calls
            calls += 1
            if calls == 2:
                raise ValueError("corrupted id on revert re-read")
            return orig_get(cid)

        monkeypatch.setattr(svc.repository, "get_conversation", flaky_get)
        with pytest.raises(JsonRpcError) as reread_err:
            await svc.handle_thread_revert(
                {"threadId": parent.id, "beforeTurnId": "turn-1"},
                sess,  # type: ignore[arg-type]
            )
        assert calls == 2
        assert reread_err.value.code == INVALID_REQUEST
        assert reread_err.value.message == "invalid thread id: corrupted id on revert re-read"
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 2. thread/fork sandbox+permissions check order (thread_processor.rs:5318-5405)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_fork_sandbox_permissions_order_matches_upstream(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    bad_id = "bad/id"
    get_calls = 0
    orig_get = svc.repository.get_conversation

    def counting_get(cid: str) -> Any:
        nonlocal get_calls
        get_calls += 1
        return orig_get(cid)

    monkeypatch.setattr(svc.repository, "get_conversation", counting_get)
    try:
        # sandbox + permissions fires BEFORE get_conversation (invalid thread id).
        with pytest.raises(JsonRpcError) as sb_err:
            await svc.handle_thread_fork(
                {"threadId": bad_id, "sandbox": "workspace-write", "permissions": {"id": "p"}},
                sess,  # type: ignore[arg-type]
            )
        assert sb_err.value.code == INVALID_REQUEST
        assert "cannot both be set" in sb_err.value.message
        assert get_calls == 0

        # sandboxPolicy + permissions also fires BEFORE get_conversation.
        with pytest.raises(JsonRpcError) as sp_err:
            await svc.handle_thread_fork(
                {
                    "threadId": bad_id,
                    "sandboxPolicy": {"type": "workspaceWrite"},
                    "permissions": {"id": "p"},
                },
                sess,  # type: ignore[arg-type]
            )
        assert sp_err.value.code == INVALID_REQUEST
        assert "cannot both be set" in sp_err.value.message
        assert get_calls == 0

        # attachToSource + deferGoalContinuation (5374) fires BEFORE sandbox+permissions (5383).
        with pytest.raises(JsonRpcError) as attach_err:
            await svc.handle_thread_fork(
                {
                    "threadId": bad_id,
                    "attachToSource": True,
                    "deferGoalContinuation": True,
                    "sandbox": "workspace-write",
                    "permissions": {"id": "p"},
                },
                sess,  # type: ignore[arg-type]
            )
        assert attach_err.value.code == INVALID_REQUEST
        assert attach_err.value.message == "attachToSource cannot be combined with ephemeral or deferGoalContinuation"
        assert get_calls == 0

        # experimentalPredictionMode + !ephemeral (5343) fires BEFORE attachToSource (5374).
        with pytest.raises(JsonRpcError) as pred_eph_err:
            await svc.handle_thread_fork(
                {
                    "threadId": bad_id,
                    "experimentalPredictionMode": True,
                    "ephemeral": False,
                    "attachToSource": True,
                },
                sess,  # type: ignore[arg-type]
            )
        assert pred_eph_err.value.code == INVALID_REQUEST
        assert pred_eph_err.value.message == "`experimentalPredictionMode` requires `ephemeral: true`"
        assert get_calls == 0

        # experimentalPredictionMode + config overrides (5338) fires BEFORE sandbox+permissions (5383).
        with pytest.raises(JsonRpcError) as pred_cfg_err:
            await svc.handle_thread_fork(
                {
                    "threadId": bad_id,
                    "experimentalPredictionMode": True,
                    "ephemeral": True,
                    "sandbox": "workspace-write",
                    "permissions": {"id": "p"},
                },
                sess,  # type: ignore[arg-type]
            )
        assert pred_cfg_err.value.code == INVALID_REQUEST
        assert pred_cfg_err.value.message == "`experimentalPredictionMode` cannot be combined with configuration overrides"
        assert get_calls == 0

        # experimentalPredictionMode + lastTurnId (5388) fires BEFORE get_conversation (5394).
        with pytest.raises(JsonRpcError) as pred_cut_err:
            await svc.handle_thread_fork(
                {
                    "threadId": bad_id,
                    "experimentalPredictionMode": True,
                    "ephemeral": True,
                    "lastTurnId": "t1",
                },
                sess,  # type: ignore[arg-type]
            )
        assert pred_cut_err.value.code == INVALID_REQUEST
        assert (
            pred_cut_err.value.message
            == "`experimentalPredictionMode` requires a thread id without a path or turn cutoff"
        )
        assert get_calls == 0

        # permissions="invalid" without sandbox still reaches validate_and_normalize_permissions_profile.
        parent = svc.repository.create_conversation(
            title="Fork Parent",
            workspace_root=str(svc.default_workspace),
            execution_cwd=str(svc.default_workspace),
        )
        with pytest.raises(JsonRpcError) as type_err:
            await svc.handle_thread_fork(
                {"threadId": parent.id, "permissions": "invalid"},
                sess,  # type: ignore[arg-type]
            )
        assert type_err.value.code == INVALID_PARAMS
        assert "permissions must be an object" in type_err.value.message
        assert get_calls == 1
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 3. _ensure_direct_input_allowed on thread/rollback, turn/start, turn/steer
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_rollback_enforces_direct_input_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)
    store_id = svc._store_id()
    try:
        parent = svc.repository.create_conversation(
            title="Parent", workspace_root=ws, execution_cwd=ws
        )
        v2_eph = svc.repository.create_conversation(
            title="V2 Ephemeral Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
            ephemeral=True,
        )
        svc.thread_runtime(store_id, v2_eph.id).multi_agent_version = "v2"
        with pytest.raises(JsonRpcError) as err:
            await svc.handle_thread_rollback(
                {"threadId": v2_eph.id, "numTurns": 1},
                sess,  # type: ignore[arg-type]
            )
        assert err.value.code == INVALID_REQUEST
        assert err.value.message == _DIRECT_INPUT_ERROR

        # Snapshot fallback when runtime does not hold multi_agent_version.
        v2_snap = svc.repository.create_conversation(
            title="V2 Snapshot Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
            ephemeral=True,
            context_snapshot={"multi_agent_version": "v2"},
        )
        with pytest.raises(JsonRpcError) as snap_err:
            await svc.handle_thread_rollback(
                {"threadId": v2_snap.id, "numTurns": 1},
                sess,  # type: ignore[arg-type]
            )
        assert snap_err.value.code == INVALID_REQUEST
        assert snap_err.value.message == _DIRECT_INPUT_ERROR

        # v1 subagent passes direct-input guard and hits ephemeral check.
        v1_eph = svc.repository.create_conversation(
            title="V1 Ephemeral Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
            ephemeral=True,
        )
        svc.thread_runtime(store_id, v1_eph.id).multi_agent_version = "v1"
        with pytest.raises(JsonRpcError) as v1_err:
            await svc.handle_thread_rollback(
                {"threadId": v1_eph.id, "numTurns": 1},
                sess,  # type: ignore[arg-type]
            )
        assert v1_err.value.code == INVALID_REQUEST
        assert v1_err.value.message == f"Cannot rollback an ephemeral thread: {v1_eph.id}"

        # Non-spawn thread with v2 passes direct-input guard.
        other_eph = svc.repository.create_conversation(
            title="Other Ephemeral",
            workspace_root=ws,
            execution_cwd=ws,
            thread_source="subAgentThreadSpawn",
            ephemeral=True,
        )
        svc.thread_runtime(store_id, other_eph.id).multi_agent_version = "v2"
        with pytest.raises(JsonRpcError) as other_err:
            await svc.handle_thread_rollback(
                {"threadId": other_eph.id, "numTurns": 1},
                sess,  # type: ignore[arg-type]
            )
        assert other_err.value.code == INVALID_REQUEST
        assert other_err.value.message == f"Cannot rollback an ephemeral thread: {other_eph.id}"
    finally:
        await svc.shutdown()


@pytest.mark.asyncio
async def test_turn_start_enforces_direct_input_guard_before_config_and_provider_checks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)
    store_id = svc._store_id()
    load_cfg_calls = 0

    def fail_load_config(*_args: Any, **_kwargs: Any) -> Any:
        nonlocal load_cfg_calls
        load_cfg_calls += 1
        raise AssertionError("load_config must not run before _ensure_direct_input_allowed")

    try:
        parent = svc.repository.create_conversation(
            title="Parent", workspace_root=ws, execution_cwd=ws
        )
        v2_rt = svc.repository.create_conversation(
            title="V2 RT Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
        )
        svc._loaded_threads[v2_rt.id] = None
        svc.thread_runtime(store_id, v2_rt.id).multi_agent_version = "v2"

        v2_snap = svc.repository.create_conversation(
            title="V2 Snap Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
            context_snapshot={"multi_agent_version": "v2"},
        )
        svc._loaded_threads[v2_snap.id] = None

        monkeypatch.setattr("backend.app_server.service.load_config", fail_load_config)
        for tid in (v2_rt.id, v2_snap.id):
            with pytest.raises(JsonRpcError) as err:
                await svc.handle_turn_start(
                    {"threadId": tid, "input": [{"type": "text", "text": "hello"}]},
                    sess,  # type: ignore[arg-type]
                )
            assert err.value.code == INVALID_REQUEST
            assert err.value.message == _DIRECT_INPUT_ERROR
        assert load_cfg_calls == 0

        # v1 subagent and non-spawn v2 thread pass direct-input guard and reach load_config.
        v1 = svc.repository.create_conversation(
            title="V1 Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
        )
        svc._loaded_threads[v1.id] = None
        svc.thread_runtime(store_id, v1.id).multi_agent_version = "v1"

        non_spawn = svc.repository.create_conversation(
            title="Non-spawn V2",
            workspace_root=ws,
            execution_cwd=ws,
            thread_source="subAgentThreadSpawn",
        )
        svc._loaded_threads[non_spawn.id] = None
        svc.thread_runtime(store_id, non_spawn.id).multi_agent_version = "v2"

        for tid in (v1.id, non_spawn.id):
            with pytest.raises(AssertionError, match="load_config must not run"):
                await svc.handle_turn_start(
                    {"threadId": tid, "input": [{"type": "text", "text": "hello"}]},
                    sess,  # type: ignore[arg-type]
                )
        assert load_cfg_calls == 2
    finally:
        await svc.shutdown()


@pytest.mark.asyncio
async def test_turn_steer_enforces_direct_input_guard_before_config_and_turn_id_checks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)
    store_id = svc._store_id()
    load_cfg_calls = 0

    def fail_load_config(*_args: Any, **_kwargs: Any) -> Any:
        nonlocal load_cfg_calls
        load_cfg_calls += 1
        raise AssertionError("load_config must not run before _ensure_direct_input_allowed")

    try:
        parent = svc.repository.create_conversation(
            title="Parent", workspace_root=ws, execution_cwd=ws
        )
        v2_rt = svc.repository.create_conversation(
            title="V2 RT Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
        )
        svc._loaded_threads[v2_rt.id] = None
        svc.thread_runtime(store_id, v2_rt.id).multi_agent_version = "v2"

        # Persisted snapshot only: summary lacks context_snapshot, so handler must load full record.
        v2_snap = svc.repository.create_conversation(
            title="V2 Snap Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
            context_snapshot={"multi_agent_version": "v2"},
        )
        svc._loaded_threads[v2_snap.id] = None

        monkeypatch.setattr("backend.app_server.service.load_config", fail_load_config)
        for tid in (v2_rt.id, v2_snap.id):
            with pytest.raises(JsonRpcError) as err:
                await svc.handle_turn_steer(
                    {"threadId": tid, "expectedTurnId": "", "input": []},
                    sess,  # type: ignore[arg-type]
                )
            assert err.value.code == INVALID_REQUEST
            assert err.value.message == _DIRECT_INPUT_ERROR
        assert load_cfg_calls == 0

        # v1 subagent and non-spawn v2 thread pass direct-input guard and reach load_config.
        v1 = svc.repository.create_conversation(
            title="V1 Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
        )
        svc._loaded_threads[v1.id] = None
        svc.thread_runtime(store_id, v1.id).multi_agent_version = "v1"

        non_spawn = svc.repository.create_conversation(
            title="Non-spawn V2",
            workspace_root=ws,
            execution_cwd=ws,
            thread_source="subAgentThreadSpawn",
        )
        svc._loaded_threads[non_spawn.id] = None
        svc.thread_runtime(store_id, non_spawn.id).multi_agent_version = "v2"

        for tid in (v1.id, non_spawn.id):
            with pytest.raises(AssertionError, match="load_config must not run"):
                await svc.handle_turn_steer(
                    {"threadId": tid, "expectedTurnId": "", "input": []},
                    sess,  # type: ignore[arg-type]
                )
        assert load_cfg_calls == 2
    finally:
        await svc.shutdown()
