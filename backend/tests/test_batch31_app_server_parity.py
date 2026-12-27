"""Batch 31 parity tests for `thread/fork`, `thread/revert`, and `thread/start`.

Upstream references:
- codex-rs/app-server/src/request_processors/thread_processor.rs:5081-5086, 5396-5401
  (`thread/fork` rejects invalid thread ids as invalid_request rather than uncaught ValueError)
- codex-rs/app-server/src/request_processors/thread_processor.rs:2274-2285
  and thread_input.rs:8-36
  (`thread/revert` calls `ensure_direct_input_allowed` before `ephemeral` and `paginated` checks)
- codex-rs/app-server/src/request_processors/thread_processor.rs:5470-5489
  (`thread/fork` validation ordering: `attachToSource` -> `beforeTurnId`+`lastTurnId`
   -> `ephemeral`+`deferGoalContinuation` -> `ephemeral`+`paginated`+`includeTurns`)
- codex-rs/app-server/src/config_manager.rs:670-687, codex-rs/config/src/config_toml.rs,
  codex-rs/core/src/config/mod.rs:4735, thread_processor.rs:1349,1479
  (`config.ephemeral` is not a ConfigToml/request_override field; only top-level `ephemeral`
   triggers `"daybreakEnabled is not supported for ephemeral threads"`)
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository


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
# 1. thread/fork catches ValueError from get_conversation as INVALID_REQUEST
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_fork_invalid_thread_id_raises_invalid_request(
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
                await svc.handle_thread_fork({"threadId": bad_id}, sess)  # type: ignore[arg-type]
            assert err.value.code == INVALID_REQUEST
            assert err.value.message.startswith("invalid thread id:")

        missing_id = "conv_missing_000001"
        with pytest.raises(JsonRpcError) as missing_err:
            await svc.handle_thread_fork({"threadId": missing_id}, sess)  # type: ignore[arg-type]
        assert missing_err.value.code == INVALID_REQUEST
        assert missing_err.value.message == f"no rollout found for thread id {missing_id}"
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 2. thread/revert calls _ensure_direct_input_allowed before ephemeral/paginated
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_revert_enforces_direct_input_guard_before_ephemeral_and_history_checks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)
    store_id = svc._store_id()
    expected_msg = "direct app-server input is not allowed for multi-agent v2 sub-agents"
    try:
        parent = svc.repository.create_conversation(
            title="Parent",
            workspace_root=ws,
            execution_cwd=ws,
        )

        # Loaded ephemeral subAgentThreadSpawn with multi_agent_version="v2":
        # direct-input guard must fire BEFORE ephemeral check.
        v2_eph = svc.repository.create_conversation(
            title="V2 Ephemeral Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
            ephemeral=True,
        )
        svc.thread_runtime(store_id, v2_eph.id).multi_agent_version = "v2"
        with pytest.raises(JsonRpcError) as eph_err:
            await svc.handle_thread_revert(
                {"threadId": v2_eph.id, "beforeTurnId": "turn-1"},
                sess,  # type: ignore[arg-type]
            )
        assert eph_err.value.code == INVALID_REQUEST
        assert eph_err.value.message == expected_msg

        # Non-paginated subAgentThreadSpawn with multi_agent_version="v2":
        # direct-input guard must fire BEFORE paginated check.
        v2_legacy = svc.repository.create_conversation(
            title="V2 Legacy Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
            context_snapshot={"app_server_policy": {"history_mode": "legacy"}},
        )
        svc.thread_runtime(store_id, v2_legacy.id).multi_agent_version = "v2"
        with pytest.raises(JsonRpcError) as legacy_err:
            await svc.handle_thread_revert(
                {"threadId": v2_legacy.id, "beforeTurnId": "turn-1"},
                sess,  # type: ignore[arg-type]
            )
        assert legacy_err.value.code == INVALID_REQUEST
        assert legacy_err.value.message == expected_msg

        # Persisted snapshot fallback when runtime does not hold multi_agent_version.
        v2_snap = svc.repository.create_conversation(
            title="V2 Snapshot Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
            context_snapshot={"multi_agent_version": "v2"},
        )
        with pytest.raises(JsonRpcError) as snap_err:
            await svc.handle_thread_revert(
                {"threadId": v2_snap.id, "beforeTurnId": "turn-1"},
                sess,  # type: ignore[arg-type]
            )
        assert snap_err.value.code == INVALID_REQUEST
        assert snap_err.value.message == expected_msg

        # multi_agent_version="v1" subagent passes direct-input guard and hits ephemeral check.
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
            await svc.handle_thread_revert(
                {"threadId": v1_eph.id, "beforeTurnId": "turn-1"},
                sess,  # type: ignore[arg-type]
            )
        assert v1_err.value.code == INVALID_REQUEST
        assert v1_err.value.message == "ephemeral threads do not support thread/revert"

        # Untracked multi_agent_version subagent passes direct-input guard.
        unset_eph = svc.repository.create_conversation(
            title="Unset MAV Ephemeral Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=parent.id,
            thread_source="subAgentThreadSpawn",
            ephemeral=True,
        )
        with pytest.raises(JsonRpcError) as unset_err:
            await svc.handle_thread_revert(
                {"threadId": unset_eph.id, "beforeTurnId": "turn-1"},
                sess,  # type: ignore[arg-type]
            )
        assert unset_err.value.code == INVALID_REQUEST
        assert unset_err.value.message == "ephemeral threads do not support thread/revert"

        # Non-spawned thread (no parent_conversation_id -> subAgentOther) with v2 passes.
        other_eph = svc.repository.create_conversation(
            title="Other Ephemeral Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            thread_source="subAgentThreadSpawn",
            ephemeral=True,
        )
        svc.thread_runtime(store_id, other_eph.id).multi_agent_version = "v2"
        with pytest.raises(JsonRpcError) as other_err:
            await svc.handle_thread_revert(
                {"threadId": other_eph.id, "beforeTurnId": "turn-1"},
                sess,  # type: ignore[arg-type]
            )
        assert other_err.value.code == INVALID_REQUEST
        assert other_err.value.message == "ephemeral threads do not support thread/revert"
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 3. thread/fork validation ordering matches thread_processor.rs:5470-5489
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_fork_validation_ordering_matches_upstream(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)
    try:
        legacy_parent = svc.repository.create_conversation(
            title="Legacy Parent",
            workspace_root=ws,
            execution_cwd=ws,
            context_snapshot={"app_server_policy": {"history_mode": "legacy"}},
        )
        # attachToSource + !paginated fires BEFORE beforeTurnId + lastTurnId.
        with pytest.raises(JsonRpcError) as attach_err:
            await svc.handle_thread_fork(
                {
                    "threadId": legacy_parent.id,
                    "attachToSource": True,
                    "lastTurnId": "t1",
                    "beforeTurnId": "t2",
                },
                sess,  # type: ignore[arg-type]
            )
        assert attach_err.value.code == INVALID_REQUEST
        assert attach_err.value.message == "attachToSource requires a paginated parent"

        paginated = await svc.handle_thread_start({"cwd": ws}, sess)  # type: ignore[arg-type]
        paginated_id = paginated["thread"]["id"]

        for extra, expected in (
            # beforeTurnId + lastTurnId fires BEFORE ephemeral + deferGoalContinuation.
            (
                {
                    "lastTurnId": "t1",
                    "beforeTurnId": "t2",
                    "ephemeral": True,
                    "deferGoalContinuation": True,
                },
                "`beforeTurnId` cannot be combined with `lastTurnId`",
            ),
            # beforeTurnId + lastTurnId fires BEFORE ephemeral + paginated + excludeTurns: false.
            (
                {
                    "lastTurnId": "t1",
                    "beforeTurnId": "t2",
                    "ephemeral": True,
                    "excludeTurns": False,
                },
                "`beforeTurnId` cannot be combined with `lastTurnId`",
            ),
            # ephemeral + deferGoalContinuation fires BEFORE ephemeral + paginated + excludeTurns: false.
            (
                {
                    "ephemeral": True,
                    "deferGoalContinuation": True,
                    "excludeTurns": False,
                },
                "`deferGoalContinuation` cannot be combined with `ephemeral`",
            ),
            # ephemeral + paginated + excludeTurns: false fires last.
            (
                {"ephemeral": True, "excludeTurns": False},
                "ephemeral paginated thread/fork requires `excludeTurns: true`",
            ),
        ):
            with pytest.raises(JsonRpcError) as fork_err:
                await svc.handle_thread_fork(
                    {"threadId": paginated_id, **extra},
                    sess,  # type: ignore[arg-type]
                )
            assert fork_err.value.code == INVALID_REQUEST
            assert fork_err.value.message == expected
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 4. thread/start config.ephemeral does NOT reject daybreakEnabled (upstream parity)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_start_config_ephemeral_does_not_reject_daybreak_enabled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)
    try:
        for flag in (True, False):
            started = await svc.handle_thread_start(
                {"cwd": ws, "config": {"ephemeral": True}, "daybreakEnabled": flag},
                sess,  # type: ignore[arg-type]
            )
            assert started["thread"]["ephemeral"] is False
            assert started["thread"]["daybreakEnabled"] is flag

        with pytest.raises(JsonRpcError) as top_eph_err:
            await svc.handle_thread_start(
                {"cwd": ws, "ephemeral": True, "daybreakEnabled": True},
                sess,  # type: ignore[arg-type]
            )
        assert top_eph_err.value.code == INVALID_REQUEST
        assert top_eph_err.value.message == "daybreakEnabled is not supported for ephemeral threads"
    finally:
        await svc.shutdown()
