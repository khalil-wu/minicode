"""Batch 14 parity tests for thread/revert, thread/rollback, thread/resume, thread/read, and thread/compact/start.

Covers (cross-checked against codex-rs app-server/src/request_processors/thread_processor.rs):
1. thread/revert (B1-B4) & handle_thread_rollback consistency:
   - B1: rejects when service is draining
   - B2: rejects closing/archived threads without leaking or clearing foreign closing fence
   - B3: drains active turns & subagents before truncating, acquires & releases query guard
     and closing fence on both success and failure (including turn-not-found, subagent failure,
     and query-guard timeout)
   - B4: broadcasts `thread/reverted` via `after_response` (not before RPC response returns);
     `handle_thread_rollback` aligns draining/closing/archived/query-guard handling
2. thread/resume (S1, S2, S4):
   - S1: rejects closing thread (direct threadId and path-resolved threadId) with codex-rs message
   - S2: allows empty threadId when valid materialized rollout path is supplied; rejects bogus/symlink paths
   - S4a: falls back to `config.approval_policy` when `approvalPolicy` omitted; typed wins; rejects invalid/empty
   - S4b: clears ambient `config.llm.reasoning_effort` when persisted `model_selection` has `reasoning_effort=None`
     without an explicit model/provider/effort override; preserves explicit override
3. thread/read (R1-R3):
   - R1: resolves status to `active` when live turn exists despite stale `idle` cache; interrupts stale
     `inProgress` turns when resolved status is not `active`
   - R2: overlays live `model` from `last_thread_settings` for loaded threads
   - R3: emits `deprecationNotice` for paginated `includeTurns=True` with exact codex-rs summary
4. thread/compact/start (C1-C2):
   - C1: rejects when service is draining without acquiring query guard
   - C2: enforces managed `model_provider` requirement (`modelProviderPolicyConflict`) and releases guard cleanly
"""
from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.agent.conversation_query_guard import conversation_query_guards
from backend.app_server.protocol import INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import ActiveTurn, AppServerService, _THREAD_COORDINATOR
from backend.app_server.thread_rollout import record_session_metadata, rollout_path
from backend.config import load_config
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env


class _DeferredSession:
    """Session that records immediate notifications separately from after_response callbacks."""

    def __init__(self) -> None:
        self.immediate: list[tuple[str, dict[str, Any]]] = []
        self.after_callbacks: list[Any] = []
        self.after_emitted: list[tuple[str, dict[str, Any]]] = []
        self._flushing = False

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        if self._flushing:
            self.after_emitted.append((method, params))
        else:
            self.immediate.append((method, params))

    def after_response(self, cb: Any) -> None:
        self.after_callbacks.append(cb)

    async def flush_after_response(self) -> None:
        self._flushing = True
        try:
            while self.after_callbacks:
                cb = self.after_callbacks.pop(0)
                result = cb()
                if asyncio.iscoroutine(result):
                    await result
        finally:
            self._flushing = False


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    return AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=ws)


def _seed_paginated_turns(svc: AppServerService, *, turn_count: int = 2, history_mode: str = "paginated") -> Any:
    rec = svc.repository.create_conversation(
        title="revert-test",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        context_snapshot={"app_server_meta": {"history_mode": history_mode}},
    )
    transcript: list[dict[str, Any]] = []
    for i in range(turn_count):
        turn_id = f"turn-{i}"
        transcript.append(
            {
                "id": f"u-{i}",
                "turn_id": turn_id,
                "root_turn_id": turn_id,
                "role": "user",
                "content": f"prompt {i}",
                "timestamp": 1000 + i * 10,
            }
        )
        transcript.append(
            {
                "id": f"a-{i}",
                "turn_id": turn_id,
                "root_turn_id": turn_id,
                "role": "assistant",
                "content": f"reply {i}",
                "timestamp": 1005 + i * 10,
                "completed_at": 1006 + i * 10,
            }
        )
    rec.transcript = transcript
    return svc.repository.save_conversation(rec)


# ---------------------------------------------------------------------------
# 1. thread/revert (B1-B4) & handle_thread_rollback consistency
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_revert_rejects_draining(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    rec = _seed_paginated_turns(svc)
    session = _DeferredSession()
    svc._draining = True

    with pytest.raises(JsonRpcError) as exc_info:
        await svc.handle_thread_revert({"threadId": rec.id, "beforeTurnId": "turn-1"}, session)

    assert exc_info.value.code == INVALID_REQUEST
    assert "draining" in exc_info.value.message.lower()
    assert _THREAD_COORDINATOR.closing_operation(svc._store_id(), rec.id) is None
    assert conversation_query_guards().active_claim(rec.id) is None


@pytest.mark.asyncio
async def test_thread_revert_rejects_closing_without_clearing_foreign_fence(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    rec = _seed_paginated_turns(svc)
    store_id = svc._store_id()
    session = _DeferredSession()

    acquired, _ = _THREAD_COORDINATOR.try_begin_closing(store_id, rec.id, "archive")
    assert acquired is True
    try:
        with pytest.raises(JsonRpcError) as exc_info:
            await svc.handle_thread_revert({"threadId": rec.id, "beforeTurnId": "turn-1"}, session)
        assert exc_info.value.code == INVALID_REQUEST
        assert "closing (archive)" in exc_info.value.message
        assert _THREAD_COORDINATOR.closing_operation(store_id, rec.id) == "archive"
    finally:
        _THREAD_COORDINATOR.end_closing(store_id, rec.id, "archive")


@pytest.mark.asyncio
async def test_thread_revert_rejects_archived_and_releases_fence(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    rec = _seed_paginated_turns(svc)
    svc.repository.set_archived(rec.id, True)
    session = _DeferredSession()

    with pytest.raises(JsonRpcError) as exc_info:
        await svc.handle_thread_revert({"threadId": rec.id, "beforeTurnId": "turn-1"}, session)

    assert exc_info.value.code == INVALID_REQUEST
    assert "archived" in exc_info.value.message.lower()
    assert _THREAD_COORDINATOR.closing_operation(svc._store_id(), rec.id) is None
    assert conversation_query_guards().active_claim(rec.id) is None


@pytest.mark.asyncio
async def test_thread_revert_drains_active_turn_and_subagents_and_broadcasts_after_response(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    svc = _make_service(tmp_path)
    rec = _seed_paginated_turns(svc, turn_count=2)
    store_id = svc._store_id()
    session = _DeferredSession()
    svc._loaded_threads[rec.id] = 60
    svc._subscribe_thread(rec.id, session)

    stopped_events: list[str] = []

    async def _fake_turn_task() -> None:
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            stopped_events.append("turn_cancelled")
            raise

    task = asyncio.create_task(_fake_turn_task())
    await asyncio.sleep(0)
    active = ActiveTurn(rec.id, "turn-active", asyncio.Event(), task=task)
    assert _THREAD_COORDINATOR.try_register_turn(store_id, rec.id, active) is None

    class _FakeSubagentRuntime:
        _journal_root = tmp_path / "journals"

        async def stop_subagent_tasks_for_conversation(self, cid: str, *, reason: str = "") -> bool:
            assert cid == rec.id
            stopped_events.append(f"subagents:{reason}")
            return True

    import backend.agent.runtime as runtime_mod

    monkeypatch.setattr(runtime_mod, "default_runtime_if_initialized", lambda: _FakeSubagentRuntime())

    try:
        resp = await svc.handle_thread_revert({"threadId": rec.id, "beforeTurnId": "turn-1"}, session)
    finally:
        _THREAD_COORDINATOR.unregister_turn(store_id, rec.id, "turn-active", owner=active)
        if not task.done():
            task.cancel()

    assert stopped_events == ["turn_cancelled", "subagents:conversation_reverted"]
    assert active.cancel_event.is_set()
    assert resp["thread"]["id"] == rec.id
    assert resp["thread"]["turns"] == []
    # Guard & closing fence released immediately.
    assert _THREAD_COORDINATOR.closing_operation(store_id, rec.id) is None
    assert conversation_query_guards().active_claim(rec.id) is None
    # B4: `thread/reverted` MUST NOT fire before response; queued in after_response.
    assert [m for m, _ in session.immediate] == []
    assert len(session.after_callbacks) == 1
    await session.flush_after_response()
    assert session.after_emitted == [("thread/reverted", {"threadId": rec.id})]

    updated = svc.repository.get_conversation(rec.id)
    assert updated is not None
    assert {m.get("turn_id") for m in updated.transcript} == {"turn-0"}


@pytest.mark.asyncio
async def test_thread_revert_releases_guard_and_fence_on_error_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    svc = _make_service(tmp_path)
    svc._drain_timeout = 0.05
    rec = _seed_paginated_turns(svc, turn_count=2)
    store_id = svc._store_id()
    session = _DeferredSession()

    # 1. Missing beforeTurnId after acquiring guard & fence.
    with pytest.raises(JsonRpcError) as exc_info:
        await svc.handle_thread_revert({"threadId": rec.id, "beforeTurnId": "turn-missing"}, session)
    assert exc_info.value.code == INVALID_PARAMS
    assert _THREAD_COORDINATOR.closing_operation(store_id, rec.id) is None
    assert conversation_query_guards().active_claim(rec.id) is None

    # 2. Subagent stop failure aborts before mutating and releases fence.
    class _FailingSubagentRuntime:
        async def stop_subagent_tasks_for_conversation(self, _cid: str, *, reason: str = "") -> bool:
            return False

    import backend.agent.runtime as runtime_mod

    monkeypatch.setattr(runtime_mod, "default_runtime_if_initialized", lambda: _FailingSubagentRuntime())
    with pytest.raises(JsonRpcError) as exc_info:
        await svc.handle_thread_revert({"threadId": rec.id, "beforeTurnId": "turn-1"}, session)
    assert exc_info.value.code == INTERNAL_ERROR
    assert _THREAD_COORDINATOR.closing_operation(store_id, rec.id) is None
    assert conversation_query_guards().active_claim(rec.id) is None
    monkeypatch.setattr(runtime_mod, "default_runtime_if_initialized", lambda: None)

    # 3. Busy query guard times out without mutating and releases closing fence.
    held = conversation_query_guards().try_start(rec.id, owner_id="busy-test")
    assert held is not None
    try:
        with pytest.raises(JsonRpcError) as exc_info:
            await svc.handle_thread_revert({"threadId": rec.id, "beforeTurnId": "turn-1"}, session)
        assert exc_info.value.code == INTERNAL_ERROR
        assert _THREAD_COORDINATOR.closing_operation(store_id, rec.id) is None
    finally:
        conversation_query_guards().end(held)
    assert len(svc.repository.get_conversation(rec.id).transcript) == 4


@pytest.mark.asyncio
async def test_thread_rollback_closing_archived_and_guard_consistency(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    svc._drain_timeout = 0.05
    rec = _seed_paginated_turns(svc, turn_count=2)
    store_id = svc._store_id()
    session = _DeferredSession()

    # Closing fence blocks rollback without clearing foreign fence.
    acquired, _ = _THREAD_COORDINATOR.try_begin_closing(store_id, rec.id, "delete")
    assert acquired is True
    try:
        with pytest.raises(JsonRpcError) as exc_info:
            await svc.handle_thread_rollback({"threadId": rec.id, "numTurns": 1}, session)
        assert exc_info.value.code == INVALID_REQUEST
        assert exc_info.value.data == {"codexErrorInfo": "threadRollbackFailed"}
        assert _THREAD_COORDINATOR.closing_operation(store_id, rec.id) == "delete"
    finally:
        _THREAD_COORDINATOR.end_closing(store_id, rec.id, "delete")

    # Query guard timeout leaves thread intact and releases closing fence.
    held = conversation_query_guards().try_start(rec.id, owner_id="rollback-busy")
    assert held is not None
    try:
        with pytest.raises(JsonRpcError) as exc_info:
            await svc.handle_thread_rollback({"threadId": rec.id, "numTurns": 1}, session)
        assert exc_info.value.code == INTERNAL_ERROR
        assert _THREAD_COORDINATOR.closing_operation(store_id, rec.id) is None
    finally:
        conversation_query_guards().end(held)

    # Normal rollback succeeds and releases both guard and closing fence.
    rolled = await svc.handle_thread_rollback({"threadId": rec.id, "numTurns": 1}, session)
    assert [t["id"] for t in rolled["thread"]["turns"]] == ["turn-0"]
    assert _THREAD_COORDINATOR.closing_operation(store_id, rec.id) is None
    assert conversation_query_guards().active_claim(rec.id) is None

    # Archived thread rejected.
    svc.repository.set_archived(rec.id, True)
    with pytest.raises(JsonRpcError) as exc_info:
        await svc.handle_thread_rollback({"threadId": rec.id, "numTurns": 1}, session)
    assert exc_info.value.code == INVALID_REQUEST
    assert exc_info.value.data == {"codexErrorInfo": "threadRollbackFailed"}
    assert _THREAD_COORDINATOR.closing_operation(store_id, rec.id) is None


# ---------------------------------------------------------------------------
# 2. thread/resume (S1, S2, S4)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("closing_op", ["unload", "archive"])
async def test_thread_resume_rejects_closing_thread(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, closing_op: str
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    rec = _seed_paginated_turns(svc, turn_count=1)
    store_id = svc._store_id()
    session = _DeferredSession()

    acquired, _ = _THREAD_COORDINATOR.try_begin_closing(store_id, rec.id, closing_op)
    assert acquired is True
    try:
        with pytest.raises(JsonRpcError) as exc_info:
            await svc.handle_thread_resume({"threadId": rec.id}, session)
        assert exc_info.value.code == INVALID_REQUEST
        assert exc_info.value.message == (
            f"thread {rec.id} is closing; retry thread/resume after the thread is closed"
        )
    finally:
        _THREAD_COORDINATOR.end_closing(store_id, rec.id, closing_op)


@pytest.mark.asyncio
async def test_thread_resume_allows_empty_thread_id_with_valid_path_and_checks_closing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    rec = _seed_paginated_turns(svc, turn_count=1)
    store_id = svc._store_id()
    record_session_metadata(store_id, rec)
    rpath = rollout_path(store_id, rec.id)
    assert rpath.is_file()
    session = _DeferredSession()

    # S2 + S1 combined: closing thread resolved via path is rejected.
    acquired, _ = _THREAD_COORDINATOR.try_begin_closing(store_id, rec.id, "unload")
    assert acquired is True
    try:
        with pytest.raises(JsonRpcError) as exc_info:
            await svc.handle_thread_resume({"threadId": "", "path": str(rpath)}, session)
        assert exc_info.value.code == INVALID_REQUEST
        assert exc_info.value.message == (
            f"thread {rec.id} is closing; retry thread/resume after the thread is closed"
        )
    finally:
        _THREAD_COORDINATOR.end_closing(store_id, rec.id, "unload")

    # S2 valid: empty threadId with valid rollout path resumes the thread.
    resumed = await svc.handle_thread_resume({"threadId": "", "path": str(rpath)}, session)
    assert resumed["thread"]["id"] == rec.id

    # S2 invalid: symlink and nonexistent path rejected; non-string path rejected.
    link = tmp_path / "forged.jsonl"
    link.symlink_to(rpath)
    with pytest.raises(JsonRpcError) as exc_link:
        await svc.handle_thread_resume({"threadId": "", "path": str(link)}, session)
    assert exc_link.value.code == INVALID_REQUEST
    with pytest.raises(JsonRpcError) as exc_missing:
        await svc.handle_thread_resume({"threadId": "", "path": str(tmp_path / "missing.jsonl")}, session)
    assert exc_missing.value.code == INVALID_REQUEST
    with pytest.raises(JsonRpcError) as exc_type:
        await svc.handle_thread_resume({"threadId": "", "path": 123}, session)
    assert exc_type.value.code == INVALID_PARAMS


@pytest.mark.asyncio
async def test_thread_resume_config_approval_policy_fallback_and_validation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    rec = _seed_paginated_turns(svc, turn_count=1)
    session = _DeferredSession()

    # Fallback to config.approval_policy when approvalPolicy is omitted.
    resumed = await svc.handle_thread_resume(
        {"threadId": rec.id, "config": {"approval_policy": "never"}},
        session,
    )
    assert resumed["approvalPolicy"] == "never"
    stored_policy = (svc.repository.get_conversation(rec.id).context_snapshot or {}).get("app_server_policy") or {}
    assert stored_policy["approval_policy"] == "never"

    # Typed approvalPolicy takes precedence over config.approval_policy on cold resume.
    svc2 = AppServerService(repository=svc.repository, default_workspace=svc.default_workspace)
    resumed2 = await svc2.handle_thread_resume(
        {
            "threadId": rec.id,
            "approvalPolicy": "on-request",
            "config": {"approval_policy": "never"},
        },
        _DeferredSession(),
    )
    assert resumed2["approvalPolicy"] == "on-request"

    # Empty or invalid config.approval_policy raises INVALID_PARAMS.
    svc3 = AppServerService(repository=svc.repository, default_workspace=svc.default_workspace)
    with pytest.raises(JsonRpcError) as exc_empty:
        await svc3.handle_thread_resume({"threadId": rec.id, "config": {"approval_policy": ""}}, _DeferredSession())
    assert exc_empty.value.code == INVALID_PARAMS
    with pytest.raises(JsonRpcError) as exc_bad:
        await svc3.handle_thread_resume({"threadId": rec.id, "config": {"approval_policy": "bogus-policy"}}, _DeferredSession())
    assert exc_bad.value.code == INVALID_PARAMS


@pytest.mark.asyncio
async def test_thread_resume_clears_ambient_reasoning_effort_when_persisted_none(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    rec = _seed_paginated_turns(svc, turn_count=1)
    # Persist model selection with reasoning_effort explicitly None.
    svc.repository.update_thread_overrides(
        rec.id,
        model_selection={"provider": "openai", "model": "gpt-5.4", "reasoning_effort": None},
    )

    import backend.app_server.service as service_mod
    from dataclasses import replace as dc_replace

    base_cfg = load_config(cwd=svc.default_workspace)
    high_cfg = dc_replace(base_cfg, llm=dc_replace(base_cfg.llm, reasoning_effort="high"))
    monkeypatch.setattr(service_mod, "load_config", lambda cwd=None, **_kw: high_cfg)

    # Without explicit override, ambient "high" MUST be cleared to None.
    resumed = await svc.handle_thread_resume({"threadId": rec.id}, _DeferredSession())
    assert resumed["reasoningEffort"] is None
    owner = svc._thread_runtimes[(svc._store_id(), rec.id)]
    assert owner.last_thread_settings["effort"] is None

    # With explicit reasoningEffort override on cold resume, override wins.
    svc2 = AppServerService(repository=svc.repository, default_workspace=svc.default_workspace)
    resumed_override = await svc2.handle_thread_resume(
        {"threadId": rec.id, "reasoningEffort": "medium"},
        _DeferredSession(),
    )
    assert resumed_override["reasoningEffort"] == "medium"


# ---------------------------------------------------------------------------
# 3. thread/read (R1-R3)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_read_status_resolution_stale_turn_interrupt_and_live_model_overlay(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    store_id = svc._store_id()
    rec = _seed_paginated_turns(svc, turn_count=1)
    # Add an unfinished turn (no completed_at) so _thread_history_page marks it inProgress when active.
    rec.transcript.append(
        {
            "id": "u-stale",
            "turn_id": "turn-stale",
            "root_turn_id": "turn-stale",
            "role": "user",
            "content": "hanging turn",
            "timestamp": 2000,
        }
    )
    svc.repository.save_conversation(rec)
    session = _DeferredSession()

    # R1: when loaded with a live active turn but status cache is stale `idle`, report `active`.
    svc._loaded_threads[rec.id] = 60
    svc._thread_status_cache[rec.id] = {"type": "idle"}
    active = ActiveTurn(rec.id, "turn-stale", asyncio.Event())
    assert _THREAD_COORDINATOR.try_register_turn(store_id, rec.id, active) is None
    try:
        read_active = await svc.handle_thread_read({"threadId": rec.id, "includeTurns": True}, session)
    finally:
        _THREAD_COORDINATOR.unregister_turn(store_id, rec.id, "turn-stale", owner=active)

    assert read_active["thread"]["status"] == {"type": "active", "activeFlags": []}
    # R3: deprecationNotice emitted before return for paginated includeTurns=True.
    assert any(
        m == "deprecationNotice"
        and "omit `includeTurns` or set it to `false`" in p["summary"]
        for m, p in session.immediate
    )

    # R1: when not active (stale inProgress turn in serialized turns), normalize to `interrupted`.
    svc._loaded_threads.pop(rec.id, None)
    orig_serialize = svc._serialize_thread_for_service

    def _with_stale_turn(*args: Any, **kwargs: Any) -> dict[str, Any]:
        payload = orig_serialize(*args, **kwargs)
        payload["turns"] = [{"id": "turn-stale", "status": "inProgress", "items": [], "error": None}]
        return payload

    monkeypatch.setattr(svc, "_serialize_thread_for_service", _with_stale_turn)
    read_idle = await svc.handle_thread_read({"threadId": rec.id, "includeTurns": True}, _DeferredSession())
    assert read_idle["thread"]["status"] == {"type": "notLoaded"}
    assert read_idle["thread"]["turns"][0]["status"] == "interrupted"

    # R2: live model from owner.last_thread_settings overlays persisted model.
    monkeypatch.setattr(svc, "_serialize_thread_for_service", orig_serialize)
    svc._loaded_threads[rec.id] = 60
    owner = svc.thread_runtime(store_id, rec.id)
    owner.last_thread_settings = {"environments": None, "model": "gpt-live-override"}
    read_live = await svc.handle_thread_read({"threadId": rec.id, "includeTurns": False}, _DeferredSession())
    assert read_live["thread"]["model"] == "gpt-live-override"


# ---------------------------------------------------------------------------
# 4. thread/compact/start (C1-C2)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_compact_start_rejects_draining_and_provider_policy_conflict(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    rec = _seed_paginated_turns(svc, turn_count=1)
    svc.repository.update_thread_overrides(
        rec.id,
        model_selection={"provider": "openai", "model": "gpt-5.4"},
    )
    session = _DeferredSession()

    # C1: draining rejects immediately without touching query guard.
    svc._draining = True
    with pytest.raises(JsonRpcError) as exc_drain:
        await svc.handle_thread_compact_start({"threadId": rec.id}, session)
    assert exc_drain.value.code == INVALID_REQUEST
    assert "draining" in exc_drain.value.message.lower()
    assert conversation_query_guards().active_claim(rec.id) is None
    svc._draining = False

    # C2: managed model_provider requirement conflict raises INVALID_REQUEST and releases guard.
    import backend.app_server.service as service_mod
    from dataclasses import replace as dc_replace

    base_cfg = load_config(cwd=svc.default_workspace)
    fake_requirements = SimpleNamespace(
        value_for=lambda key: "anthropic" if key == "model_provider" else None
    )
    fake_stack = SimpleNamespace(requirements=fake_requirements, effective_config=lambda: {})
    policy_cfg = dc_replace(base_cfg, config_layer_stack=fake_stack)
    monkeypatch.setattr(service_mod, "load_config", lambda cwd=None, **_kw: policy_cfg)

    with pytest.raises(JsonRpcError) as exc_policy:
        await svc.handle_thread_compact_start({"threadId": rec.id}, session)
    assert exc_policy.value.code == INVALID_REQUEST
    assert exc_policy.value.data == {
        "type": "modelProviderPolicyConflict",
        "modelProvider": "openai",
        "requiredModelProvider": "anthropic",
    }
    assert conversation_query_guards().active_claim(rec.id) is None
    assert session.immediate == []
