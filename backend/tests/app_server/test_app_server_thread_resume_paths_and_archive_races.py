"""Batch 15 parity tests for thread/resume (S3), thread/read (R2-ext), and C4/B5 verification.

Cross-checked against codex-rs app-server/src/request_processors/:
1. S3 (thread/resume — thread_processor.rs:4712, 4748-4756, 5095-5126):
   - Rejects stale/mismatched requested `path` on running threads (paginated or legacy)
     with exact codex-rs message (backticks around requested/active).
   - Rejects stale/mismatched requested `path` on unloaded paginated threads with exact
     codex-rs message (no backticks, advises omitting path).
   - Accepts canonicalized equivalent `path` (e.g. `..` segment resolving to active rollout).
   - Rejects non-string `path` even when `threadId` is supplied.
   - Rejects archived threads on `thread/resume` (by threadId, by path with empty threadId,
     and after direct archive race) without invoking journal recovery or subscribing;
     succeeds after `thread/unarchive`.
   - Enforces codex-rs ordering: running archived + stale path -> archived first;
     unloaded paginated archived + stale path -> stale path first.
2. R2-ext (thread/read — thread_processor.rs:3146-3155, 3312-3326, 6808, 6998;
   request_processors.rs:622-635; thread_input.rs:12-21):
   - Exposes persisted `reasoningEffort` and `canAcceptDirectInput: None` on unloaded threads.
   - Overlays live `reasoningEffort` from `owner.last_thread_settings["effort"]` on loaded
     threads (including explicit live `None` clearing persisted effort), and preserves
     persisted effort when `"effort"` key is absent from `last_thread_settings`.
   - Sets `canAcceptDirectInput: True` on loaded non-spawned threads and `None` on loaded
     `subAgentThreadSpawn` threads (because `multi_agent_version` is not yet persisted on
     `ConversationRecord` or tracked on `ThreadRuntime`).
   - Preserves `daybreakEnabled` read directly from `context_snapshot["daybreak_enabled"]`
     (no separate `read_pending_thread_metadata` staging store exists in MiniCode).
3. C4 / B5 reality checks:
   - C4: RPC method `thread/compact/start` dispatches to `_submit_thread_compact_start`,
     returning `{}` immediately and scheduling execution via `after_response`.
   - B5: confirms `ConversationRecord` lacks `multi_agent_version` (tracked for Batch 16
     alongside S5 and spawned-thread `canAcceptDirectInput`).
"""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.app_server.thread_rollout import record_session_metadata, rollout_path
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env


class _DeferredSession:
    """Session that records immediate notifications separately from after_response callbacks."""

    def __init__(self) -> None:
        self.immediate: list[tuple[str, dict[str, Any]]] = []
        self.after_callbacks: list[Any] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.immediate.append((method, params))

    def after_response(self, cb: Any) -> None:
        self.after_callbacks.append(cb)


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    return AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=ws)


def _seed_thread(
    svc: AppServerService,
    *,
    history_mode: str = "paginated",
    model_selection: dict[str, str] | None = None,
    thread_source: str = "user",
    parent_conversation_id: str = "",
    context_snapshot: dict[str, Any] | None = None,
) -> Any:
    snap: dict[str, Any] = {
        "app_server_meta": {"history_mode": history_mode},
        "app_server_policy": {"history_mode": history_mode},
    }
    if context_snapshot:
        snap.update(context_snapshot)
    rec = svc.repository.create_conversation(
        title="batch15-test",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection=model_selection or {},
        thread_source=thread_source,
        parent_conversation_id=parent_conversation_id,
        context_snapshot=snap,
    )
    return rec


# ---------------------------------------------------------------------------
# 1. S3: thread/resume stale path & archived rejection
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_resume_rejects_stale_path_on_running_and_unloaded_paginated(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    store_id = svc._store_id()
    rec = _seed_thread(svc, history_mode="paginated")
    record_session_metadata(store_id, rec)
    active_path = rollout_path(store_id, rec.id)
    assert active_path.is_file()
    stale_path = tmp_path / "stale-events.jsonl"
    stale_path.write_text("", encoding="utf-8")

    # Non-string path rejected even when threadId is provided.
    with pytest.raises(JsonRpcError) as exc_type:
        await svc.handle_thread_resume({"threadId": rec.id, "path": 42}, _DeferredSession())
    assert exc_type.value.code == INVALID_PARAMS
    assert "path" in exc_type.value.message

    # Unloaded paginated thread rejects stale path (no backticks, advises omitting path).
    s_unloaded = _DeferredSession()
    with pytest.raises(JsonRpcError) as exc_pag:
        await svc.handle_thread_resume({"threadId": rec.id, "path": str(stale_path)}, s_unloaded)
    assert exc_pag.value.code == INVALID_REQUEST
    assert exc_pag.value.message == (
        f"cannot resume paginated thread {rec.id} with stale path: "
        f"requested {stale_path}, current {active_path}; omit path and resume by thread id"
    )
    assert rec.id not in svc._loaded_threads
    assert not svc._thread_subscribers.get(rec.id)

    # Canonicalized equivalent path (with `..`) is accepted on unloaded paginated thread.
    equiv_path = active_path.parent / ".." / active_path.parent.name / active_path.name
    resumed = await svc.handle_thread_resume({"threadId": rec.id, "path": str(equiv_path)}, _DeferredSession())
    assert resumed["thread"]["id"] == rec.id
    assert rec.id in svc._loaded_threads

    # Running thread rejects stale path (with backticks around requested & active).
    other_session = _DeferredSession()
    with pytest.raises(JsonRpcError) as exc_run:
        await svc.handle_thread_resume({"threadId": rec.id, "path": str(stale_path)}, other_session)
    assert exc_run.value.code == INVALID_REQUEST
    assert exc_run.value.message == (
        f"cannot resume running thread {rec.id} with stale path: "
        f"requested `{stale_path}`, active `{active_path}`"
    )
    assert other_session not in svc._thread_subscribers.get(rec.id, set())

    # Running thread accepts canonicalized equivalent path.
    resumed_run = await svc.handle_thread_resume({"threadId": rec.id, "path": str(equiv_path)}, other_session)
    assert resumed_run["thread"]["id"] == rec.id

    # Running legacy thread also rejects stale path (thread_processor.rs:4748-4756).
    legacy = _seed_thread(svc, history_mode="legacy")
    record_session_metadata(store_id, legacy)
    legacy_path = rollout_path(store_id, legacy.id)
    svc._loaded_threads[legacy.id] = 60
    with pytest.raises(JsonRpcError) as exc_legacy_run:
        await svc.handle_thread_resume({"threadId": legacy.id, "path": str(stale_path)}, _DeferredSession())
    assert exc_legacy_run.value.code == INVALID_REQUEST
    assert exc_legacy_run.value.message == (
        f"cannot resume running thread {legacy.id} with stale path: "
        f"requested `{stale_path}`, active `{legacy_path}`"
    )

    # Unloaded legacy thread is outside the paginated-only stale path check (thread_processor.rs:5097).
    svc._loaded_threads.pop(legacy.id, None)
    resumed_legacy = await svc.handle_thread_resume(
        {"threadId": legacy.id, "path": str(stale_path)}, _DeferredSession()
    )
    assert resumed_legacy["thread"]["id"] == legacy.id


@pytest.mark.asyncio
async def test_thread_resume_rejects_archived_and_succeeds_after_unarchive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    store_id = svc._store_id()
    rec = _seed_thread(svc, history_mode="paginated")
    record_session_metadata(store_id, rec)
    active_path = rollout_path(store_id, rec.id)
    stale_path = tmp_path / "old-events.jsonl"
    stale_path.write_text("", encoding="utf-8")

    # Archive via RPC and verify journal recovery is NOT invoked on rejected resume.
    recover_calls: list[str] = []
    orig_recover = svc._recover_thread_journal

    async def _track_recover(tid: str) -> None:
        recover_calls.append(tid)
        await orig_recover(tid)

    monkeypatch.setattr(svc, "_recover_thread_journal", _track_recover)

    await svc.handle_thread_archive({"threadId": rec.id}, _DeferredSession())
    expected_arch_msg = f"session {rec.id} is archived. Run `codex unarchive {rec.id}` to unarchive it first."

    # By threadId.
    with pytest.raises(JsonRpcError) as exc_id:
        await svc.handle_thread_resume({"threadId": rec.id}, _DeferredSession())
    assert exc_id.value.code == INVALID_REQUEST
    assert exc_id.value.message == expected_arch_msg
    assert recover_calls == []
    assert rec.id not in svc._loaded_threads

    # By materialized rollout path with empty threadId (S2 + S3 combined).
    with pytest.raises(JsonRpcError) as exc_path:
        await svc.handle_thread_resume({"threadId": "", "path": str(active_path)}, _DeferredSession())
    assert exc_path.value.code == INVALID_REQUEST
    assert exc_path.value.message == expected_arch_msg
    assert recover_calls == []

    # Ordering (unloaded paginated): stale path error precedes archived error (thread_processor.rs:5100-5126).
    with pytest.raises(JsonRpcError) as exc_order_unloaded:
        await svc.handle_thread_resume({"threadId": rec.id, "path": str(stale_path)}, _DeferredSession())
    assert exc_order_unloaded.value.code == INVALID_REQUEST
    assert exc_order_unloaded.value.message.startswith(
        f"cannot resume paginated thread {rec.id} with stale path:"
    )

    # Ordering (running): archived error precedes stale path error (thread_processor.rs:4712 -> 5120 -> 4748).
    svc._loaded_threads[rec.id] = 60
    try:
        with pytest.raises(JsonRpcError) as exc_order_running:
            await svc.handle_thread_resume({"threadId": rec.id, "path": str(stale_path)}, _DeferredSession())
        assert exc_order_running.value.code == INVALID_REQUEST
        assert exc_order_running.value.message == expected_arch_msg
    finally:
        svc._loaded_threads.pop(rec.id, None)

    # Unarchive then resume succeeds.
    await svc.handle_thread_unarchive({"threadId": rec.id}, _DeferredSession())
    resumed = await svc.handle_thread_resume({"threadId": rec.id}, _DeferredSession())
    assert resumed["thread"]["id"] == rec.id
    assert rec.id in svc._loaded_threads


@pytest.mark.asyncio
async def test_load_thread_for_resume_catches_archived_race(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    rec = _seed_thread(svc, history_mode="paginated")
    svc.repository.set_archived(rec.id, True)
    with pytest.raises(JsonRpcError) as exc:
        await svc._load_thread_for_resume(rec.id, {"threadId": rec.id})
    assert exc.value.code == INVALID_REQUEST
    assert exc.value.message == f"session {rec.id} is archived. Run `codex unarchive {rec.id}` to unarchive it first."


# ---------------------------------------------------------------------------
# 2. R2-ext: thread/read reasoningEffort, canAcceptDirectInput, daybreakEnabled
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_read_reasoning_effort_can_accept_direct_input_and_daybreak(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    store_id = svc._store_id()
    rec = _seed_thread(
        svc,
        model_selection={"provider": "openai", "model": "gpt-5.4", "reasoning_effort": "high"},
        context_snapshot={"daybreak_enabled": True},
    )

    # Unloaded: exposes persisted reasoningEffort, daybreakEnabled, and canAcceptDirectInput=None.
    unloaded = await svc.handle_thread_read({"threadId": rec.id}, _DeferredSession())
    assert unloaded["thread"]["reasoningEffort"] == "high"
    assert unloaded["thread"]["canAcceptDirectInput"] is None
    assert unloaded["thread"]["daybreakEnabled"] is True

    # Loaded without `effort` key in last_thread_settings: keeps persisted effort, direct input True.
    svc._loaded_threads[rec.id] = 60
    owner = svc.thread_runtime(store_id, rec.id)
    owner.last_thread_settings = {"environments": None, "model": "gpt-live"}
    loaded_no_effort = await svc.handle_thread_read({"threadId": rec.id}, _DeferredSession())
    assert loaded_no_effort["thread"]["model"] == "gpt-live"
    assert loaded_no_effort["thread"]["reasoningEffort"] == "high"
    assert loaded_no_effort["thread"]["canAcceptDirectInput"] is True

    # Loaded with live `effort` value: overlays persisted reasoningEffort.
    owner.last_thread_settings = {"environments": None, "model": "gpt-live", "effort": "low"}
    loaded_low = await svc.handle_thread_read({"threadId": rec.id}, _DeferredSession())
    assert loaded_low["thread"]["reasoningEffort"] == "low"

    # Loaded with explicit live `effort: None`: clears persisted reasoningEffort.
    owner.last_thread_settings = {"environments": None, "model": "gpt-live", "effort": None}
    loaded_cleared = await svc.handle_thread_read({"threadId": rec.id}, _DeferredSession())
    assert loaded_cleared["thread"]["reasoningEffort"] is None

    # Spawned child thread when loaded: canAcceptDirectInput stays None until multi_agent_version exists.
    child = _seed_thread(
        svc,
        parent_conversation_id=rec.id,
        thread_source="subAgentThreadSpawn",
    )
    svc._loaded_threads[child.id] = 60
    child_read = await svc.handle_thread_read({"threadId": child.id}, _DeferredSession())
    assert child_read["thread"]["canAcceptDirectInput"] is None
    assert child_read["thread"]["reasoningEffort"] is None


# ---------------------------------------------------------------------------
# 3. C4 & B5 verified current state
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_c4_rpc_compact_start_acks_immediately_and_b5_schema_gap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    rec = _seed_thread(svc, history_mode="paginated")
    session = _DeferredSession()

    # C4: bind() registers `thread/compact/start` -> `_submit_thread_compact_start`,
    # which acknowledges {} immediately and defers execution to after_response.
    registered: dict[str, Any] = {}

    class _BindProbe:
        def configure_shared_dispatch(self, *_args: Any, **_kwargs: Any) -> None:
            pass

        def register_request(self, method: str, fn: Any) -> None:
            registered[method] = fn

    probe = _BindProbe()
    svc.bind(probe)  # type: ignore[arg-type]
    try:
        handler = registered["thread/compact/start"]
        assert handler == svc._submit_thread_compact_start
        ack = await handler({"threadId": rec.id}, session)
        assert ack == {}
        assert len(session.after_callbacks) == 1
        # Clear pending callback cleanly without running a compaction turn.
        session.after_callbacks.clear()
        await asyncio.sleep(0)
    finally:
        svc.unbind(probe)  # type: ignore[arg-type]

    # B5: confirm ConversationRecord does not yet expose multi_agent_version.
    assert not hasattr(rec, "multi_agent_version")
