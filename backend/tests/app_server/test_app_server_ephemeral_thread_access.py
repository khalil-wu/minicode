"""Batch 30 parity tests for ephemeral-thread guards and `_is_thread_ephemeral`.

Upstream references:
- codex-rs/app-server/src/request_processors/thread_processor.rs:1479-1482
  (`daybreakEnabled is not supported for ephemeral threads`)
- codex-rs/app-server/src/request_processors/thread_processor.rs:2276-2280
  (`ephemeral threads do not support thread/revert`)
- codex-rs/app-server/src/request_processors/thread_processor.rs:3204-3206, 3312-3316
  (`thread/read` unloaded vs `ephemeral threads do not support includeTurns`)
- codex-rs/app-server/src/request_processors/thread_processor.rs:3865-3915
  (`thread/turns/list` unloaded vs `ephemeral threads do not support thread/turns/list`)
- codex-rs/app-server/src/request_processors/thread_processor.rs:5343-5489
  (`thread/fork` `experimentalPredictionMode`, `thread_unload_delay_secs` ordering,
   `attachToSource`, `deferGoalContinuation`, `excludeTurns`)
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.services.codex_app_tools_service import (
    AppToolError,
    _is_thread_ephemeral,
    execute_codex_app_tool,
)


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
# 1. _is_thread_ephemeral cleanup and live-ephemeral detection
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_is_thread_ephemeral_checks_live_summary_record_and_ignores_metadata(
    tmp_path: Path,
) -> None:
    called: list[str] = []

    class _FakeRepo:
        def __init__(
            self,
            *,
            live: bool = False,
            summary: Any = None,
            record: Any = None,
        ) -> None:
            self._live = live
            self._summary = summary
            self._record = record

        def is_live_ephemeral(self, tid: str) -> bool:
            called.append(tid)
            return self._live

        def get_conversation_summary(self, _tid: str) -> Any:
            return self._summary

        def get_conversation(self, _tid: str) -> Any:
            return self._record

    # Empty thread id short-circuits without querying repo.
    assert _is_thread_ephemeral(_FakeRepo(live=True), "") is False
    assert called == []

    # Live ephemeral flag takes precedence even without summary/record.
    assert _is_thread_ephemeral(_FakeRepo(live=True), "eph-live") is True
    assert called == ["eph-live"]

    # Summary ephemeral flag works when repo lacks is_live_ephemeral.
    class _NoLiveRepo:
        def get_conversation_summary(self, _tid: str) -> Any:
            return SimpleNamespace(ephemeral=True)

        def get_conversation(self, _tid: str) -> Any:
            return None

    assert _is_thread_ephemeral(_NoLiveRepo(), "eph-summary") is True

    # Record ephemeral flag still works when summary is absent/false.
    assert (
        _is_thread_ephemeral(
            _FakeRepo(
                live=False,
                summary=SimpleNamespace(ephemeral=False),
                record=SimpleNamespace(ephemeral=True),
            ),
            "eph-record",
        )
        is True
    )

    # Dead synthetic record.metadata={"ephemeral": True} is ignored.
    assert (
        _is_thread_ephemeral(
            _FakeRepo(
                live=False,
                summary=SimpleNamespace(ephemeral=False),
                record=SimpleNamespace(ephemeral=False, metadata={"ephemeral": True}),
            ),
            "non-eph-meta",
        )
        is False
    )

    # Real ConversationRepository live ephemeral record is rejected by fork_thread.
    repo = ConversationRepository(tmp_path / "conversations")
    eph_rec = repo.create_conversation(
        title="Live Ephemeral",
        workspace_root=str(tmp_path),
        execution_cwd=str(tmp_path),
        ephemeral=True,
    )
    assert repo.is_live_ephemeral(eph_rec.id) is True
    assert _is_thread_ephemeral(repo, eph_rec.id) is True
    with pytest.raises(AppToolError) as err:
        await execute_codex_app_tool(
            "fork_thread",
            {"threadId": eph_rec.id},
            repository=repo,
        )
    assert err.value.code == "ERR_EPHEMERAL_FORK"


# ---------------------------------------------------------------------------
# 2. thread/turns/list & thread/read unloaded vs loaded ephemeral ordering
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_turns_list_and_read_reject_unloaded_ephemeral_as_not_loaded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    try:
        started = await svc.handle_thread_start(
            {"cwd": str(svc.default_workspace), "ephemeral": True},
            sess,  # type: ignore[arg-type]
        )
        eph_id = started["thread"]["id"]

        # Loaded ephemeral thread rejects thread/turns/list and thread/read(includeTurns=True).
        with pytest.raises(JsonRpcError) as list_err:
            await svc.handle_thread_turns_list({"threadId": eph_id}, sess)  # type: ignore[arg-type]
        assert list_err.value.code == INVALID_REQUEST
        assert list_err.value.message == "ephemeral threads do not support thread/turns/list"

        with pytest.raises(JsonRpcError) as read_err:
            await svc.handle_thread_read(
                {"threadId": eph_id, "includeTurns": True},
                sess,  # type: ignore[arg-type]
            )
        assert read_err.value.code == INVALID_REQUEST
        assert read_err.value.message == "ephemeral threads do not support includeTurns"

        # Materialize a user message in the in-memory ephemeral record, then drop from _loaded_threads
        # to simulate an unloaded ephemeral record with history.
        rec = svc.repository.get_conversation(eph_id)
        assert rec is not None
        rec.transcript = [{"id": "m1", "role": "user", "content": "hi"}]
        svc.repository.save_conversation(rec)
        svc._loaded_threads.pop(eph_id, None)

        # Upstream thread_processor.rs:3865-3915 & 3204-3206 report "thread not loaded: <id>".
        with pytest.raises(JsonRpcError) as unloaded_list_err:
            await svc.handle_thread_turns_list({"threadId": eph_id}, sess)  # type: ignore[arg-type]
        assert unloaded_list_err.value.code == INVALID_REQUEST
        assert unloaded_list_err.value.message == f"thread not loaded: {eph_id}"

        with pytest.raises(JsonRpcError) as unloaded_read_err:
            await svc.handle_thread_read(
                {"threadId": eph_id, "includeTurns": True},
                sess,  # type: ignore[arg-type]
            )
        assert unloaded_read_err.value.code == INVALID_REQUEST
        assert unloaded_read_err.value.message == f"thread not loaded: {eph_id}"
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 3. thread/fork experimentalPredictionMode validation ordering
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_fork_prediction_mode_validates_source_and_loaded_parent_before_delay(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)
    try:
        missing_id = "conv_missing_000001"
        with pytest.raises(JsonRpcError) as missing_err:
            await svc.handle_thread_fork(
                {
                    "threadId": missing_id,
                    "experimentalPredictionMode": True,
                    "ephemeral": True,
                    "excludeTurns": True,
                    "config": {"thread_unload_delay_secs": -1},
                },
                sess,  # type: ignore[arg-type]
            )
        assert missing_err.value.code == INVALID_REQUEST
        assert missing_err.value.message == f"no rollout found for thread id {missing_id}"

        unloaded = svc.repository.create_conversation(
            title="Unloaded Parent",
            workspace_root=ws,
            execution_cwd=ws,
        )
        with pytest.raises(JsonRpcError) as unloaded_err:
            await svc.handle_thread_fork(
                {
                    "threadId": unloaded.id,
                    "experimentalPredictionMode": True,
                    "ephemeral": True,
                    "excludeTurns": True,
                    "config": {"thread_unload_delay_secs": -1},
                },
                sess,  # type: ignore[arg-type]
            )
        assert unloaded_err.value.code == INVALID_REQUEST
        assert unloaded_err.value.message == "`experimentalPredictionMode` requires a loaded parent"

        started_eph = await svc.handle_thread_start(
            {"cwd": ws, "ephemeral": True},
            sess,  # type: ignore[arg-type]
        )
        eph_id = started_eph["thread"]["id"]
        with pytest.raises(JsonRpcError) as eph_src_err:
            await svc.handle_thread_fork(
                {
                    "threadId": eph_id,
                    "experimentalPredictionMode": True,
                    "ephemeral": True,
                    "excludeTurns": True,
                    "config": {"thread_unload_delay_secs": -1},
                },
                sess,  # type: ignore[arg-type]
            )
        assert eph_src_err.value.code == INVALID_REQUEST
        assert eph_src_err.value.message == f"no rollout found for thread id {eph_id}"

        started = await svc.handle_thread_start({"cwd": ws}, sess)  # type: ignore[arg-type]
        tid = started["thread"]["id"]
        with pytest.raises(JsonRpcError) as delay_err:
            await svc.handle_thread_fork(
                {
                    "threadId": tid,
                    "experimentalPredictionMode": True,
                    "ephemeral": True,
                    "excludeTurns": True,
                    "config": {"thread_unload_delay_secs": -1},
                },
                sess,  # type: ignore[arg-type]
            )
        assert delay_err.value.code == INVALID_REQUEST
        assert delay_err.value.message == "`thread_unload_delay_secs` must be a non-negative integer"
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 4. daybreakEnabled, thread/revert, and thread/fork ephemeral guards
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ephemeral_guards_daybreak_revert_and_fork_combinations(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)
    try:
        # daybreakEnabled (both True and False) rejected for ephemeral threads; None allowed.
        for value in (True, False):
            with pytest.raises(JsonRpcError) as db_err:
                await svc.handle_thread_start(
                    {"cwd": ws, "ephemeral": True, "daybreakEnabled": value},
                    sess,  # type: ignore[arg-type]
                )
            assert db_err.value.code == INVALID_REQUEST
            assert db_err.value.message == "daybreakEnabled is not supported for ephemeral threads"

        eph = await svc.handle_thread_start(
            {"cwd": ws, "ephemeral": True, "daybreakEnabled": None},
            sess,  # type: ignore[arg-type]
        )
        eph_id = eph["thread"]["id"]
        assert eph["thread"]["daybreakEnabled"] is None

        # thread/revert rejects ephemeral thread.
        with pytest.raises(JsonRpcError) as rev_err:
            await svc.handle_thread_revert(
                {"threadId": eph_id, "beforeTurnId": "turn-1"},
                sess,  # type: ignore[arg-type]
            )
        assert rev_err.value.code == INVALID_REQUEST
        assert rev_err.value.message == "ephemeral threads do not support thread/revert"

        # thread/fork ephemeral combination guards.
        parent = await svc.handle_thread_start({"cwd": ws}, sess)  # type: ignore[arg-type]
        parent_id = parent["thread"]["id"]
        for extra, expected in (
            (
                {"attachToSource": True, "ephemeral": True},
                "attachToSource cannot be combined with ephemeral or deferGoalContinuation",
            ),
            (
                {"attachToSource": True, "deferGoalContinuation": True},
                "attachToSource cannot be combined with ephemeral or deferGoalContinuation",
            ),
            (
                {"ephemeral": True, "deferGoalContinuation": True},
                "`deferGoalContinuation` cannot be combined with `ephemeral`",
            ),
            (
                {"ephemeral": True, "excludeTurns": False},
                "ephemeral paginated thread/fork requires `excludeTurns: true`",
            ),
        ):
            with pytest.raises(JsonRpcError) as fork_err:
                await svc.handle_thread_fork(
                    {"threadId": parent_id, **extra},
                    sess,  # type: ignore[arg-type]
                )
            assert fork_err.value.code == INVALID_REQUEST
            assert fork_err.value.message == expected
    finally:
        await svc.shutdown()
