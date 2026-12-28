"""Batch 16 parity tests for AppServerService thread/compact/start, daybreakEnabled,
thread/fork, turn/start, and turn/steer.

Cross-checked against codex-rs app-server/src/request_processors/:
1. `_submit_thread_compact_start` & `handle_thread_compact_start`
   (thread_processor.rs:1109-1112, 2596-2614):
   - Enforces managed `model_provider` requirement (`modelProviderPolicyConflict`)
     synchronously before returning the `{}` ack and scheduling `after_response`.
   - Allows matching provider and propagates `SettingsError` as `INVALID_PARAMS`
     before acking.
   - Aligns `not found` and `archived` error code/message (`INVALID_REQUEST`,
     `thread not found: <id>`) between `_submit_thread_compact_start` and
     `handle_thread_compact_start`, releasing query guards cleanly.
2. `daybreakEnabled` on `thread/start` (thread_processor.rs:1465-1482, 1708, 5754):
   - Persists `daybreakEnabled: true|false` on non-ephemeral threads and returns it
     from `thread/start`, `thread/read`, and inherited `thread/fork`.
   - Rejects `daybreakEnabled: true|false` on ephemeral threads with exact
     `INVALID_REQUEST` message `"daybreakEnabled is not supported for ephemeral threads"`.
   - Allows `daybreakEnabled: null` on ephemeral and non-ephemeral threads.
   - Rejects non-boolean/non-null `daybreakEnabled` with `INVALID_PARAMS`.
   - Ignores `daybreakEnabled` when creating a session from `supplied_history`.
3. `turn/start` & `turn/steer` managed `model_provider` enforcement
   (turn_processor.rs:554-558, 1084-1088):
   - Rejects conflicting thread `model_selection.provider` (or fallback config
     provider) with `INVALID_REQUEST` + `modelProviderPolicyConflict` before
     admitting a turn or enqueueing steer input.
   - Preserves `thread not found` precedence on unloaded unknown threads in
     `turn/steer`, and allows matching providers through.
4. `thread/fork` `attachToSource` (thread_processor.rs:5459-5464):
   - Rejects `attachToSource: true` on a legacy (non-paginated) parent with
     `INVALID_REQUEST` `"attachToSource requires a paginated parent"`, while
     allowing it on a paginated parent.
"""
from __future__ import annotations

import asyncio
from dataclasses import replace as dc_replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import backend.app_server.service as service_mod
from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import ActiveTurn, AppServerService
from backend.config import SettingsError, load_config
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env


class _DeferredSession:
    """Minimal session recording immediate notifications and after_response callbacks."""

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
    archived: bool = False,
) -> Any:
    snap: dict[str, Any] = {
        "app_server_meta": {"history_mode": history_mode},
        "app_server_policy": {"history_mode": history_mode},
    }
    rec = svc.repository.create_conversation(
        title="batch16-test",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection=model_selection or {},
        context_snapshot=snap,
    )
    if archived:
        svc.repository.set_archived(rec.id, True)
    return rec


def _install_required_provider(
    monkeypatch: pytest.MonkeyPatch,
    cwd: Path,
    required_provider: str,
    *,
    default_provider: str | None = None,
) -> None:
    base_cfg = load_config(cwd=cwd)
    fake_requirements = SimpleNamespace(
        value_for=lambda key: required_provider if key == "model_provider" else None
    )
    fake_stack = SimpleNamespace(requirements=fake_requirements, effective_config=lambda: {})
    llm_cfg = (
        dc_replace(base_cfg.llm, provider=default_provider)
        if default_provider is not None
        else base_cfg.llm
    )
    policy_cfg = dc_replace(base_cfg, llm=llm_cfg, config_layer_stack=fake_stack)
    monkeypatch.setattr(service_mod, "load_config", lambda cwd=None, **_kw: policy_cfg)


# ---------------------------------------------------------------------------
# 1. _submit_thread_compact_start & handle_thread_compact_start parity
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_submit_thread_compact_start_checks_provider_requirement_before_ack(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    rec = _seed_thread(svc, model_selection={"provider": "openai", "model": "gpt-5.4"})
    session = _DeferredSession()

    _install_required_provider(monkeypatch, svc.default_workspace, "anthropic")

    with pytest.raises(JsonRpcError) as exc_conflict:
        await svc._submit_thread_compact_start({"threadId": rec.id}, session)
    assert exc_conflict.value.code == INVALID_REQUEST
    assert exc_conflict.value.data == {
        "type": "modelProviderPolicyConflict",
        "modelProvider": "openai",
        "requiredModelProvider": "anthropic",
    }
    assert session.after_callbacks == []
    assert session.immediate == []
    assert conversation_query_guards().active_claim(rec.id) is None

    # Provider override conflicting with managed requirement is also rejected pre-ack.
    svc.repository.update_thread_overrides(
        rec.id,
        model_selection={"provider": "anthropic", "model": "claude-sonnet-4"},
    )
    with pytest.raises(JsonRpcError) as exc_override:
        await svc._submit_thread_compact_start(
            {"threadId": rec.id, "modelProvider": "openai"},
            session,
        )
    assert exc_override.value.code == INVALID_REQUEST
    assert exc_override.value.data == {
        "type": "modelProviderPolicyConflict",
        "modelProvider": "openai",
        "requiredModelProvider": "anthropic",
    }
    assert session.after_callbacks == []

    # Matching provider succeeds with {} ack and schedules after_response.
    ack = await svc._submit_thread_compact_start({"threadId": rec.id}, session)
    assert ack == {}
    assert len(session.after_callbacks) == 1
    session.after_callbacks.clear()

    # SettingsError while loading config raises INVALID_PARAMS before acking.
    def _raise_settings(cwd=None, **_kw):
        raise SettingsError("broken config")

    monkeypatch.setattr(service_mod, "load_config", _raise_settings)
    with pytest.raises(JsonRpcError) as exc_cfg:
        await svc._submit_thread_compact_start({"threadId": rec.id}, session)
    assert exc_cfg.value.code == INVALID_PARAMS
    assert "broken config" in exc_cfg.value.message
    assert session.after_callbacks == []


@pytest.mark.asyncio
async def test_thread_compact_start_aligns_not_found_and_archived_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DeferredSession()
    missing_id = "67e55044-10b1-426f-9247-bb680e5fe0c8"
    missing_local_id = "01950000-0000-7000-8000-000000000000"
    archived_rec = _seed_thread(svc, archived=True)

    for tid in (missing_id, missing_local_id, archived_rec.id):
        with pytest.raises(JsonRpcError) as exc_submit:
            await svc._submit_thread_compact_start({"threadId": tid}, session)
        with pytest.raises(JsonRpcError) as exc_handle:
            await svc.handle_thread_compact_start({"threadId": tid}, session)

        assert exc_submit.value.code == INVALID_REQUEST
        assert exc_handle.value.code == INVALID_REQUEST
        assert exc_submit.value.message == f"thread not found: {tid}"
        assert exc_handle.value.message == f"thread not found: {tid}"
        assert conversation_query_guards().active_claim(tid) is None
        assert session.after_callbacks == []


# ---------------------------------------------------------------------------
# 2. daybreakEnabled on thread/start (and inheritance on thread/fork)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_start_daybreak_enabled_and_ephemeral_validation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DeferredSession()

    # Non-boolean/non-null rejected with INVALID_PARAMS.
    for bad_value in ("true", 1, []):
        with pytest.raises(JsonRpcError) as exc_type:
            await svc.handle_thread_start(
                {"cwd": str(svc.default_workspace), "daybreakEnabled": bad_value},
                session,
            )
        assert exc_type.value.code == INVALID_PARAMS
        assert "daybreakEnabled" in exc_type.value.message

    # Ephemeral threads reject explicit boolean daybreakEnabled.
    for flag in (True, False):
        with pytest.raises(JsonRpcError) as exc_eph:
            await svc.handle_thread_start(
                {"cwd": str(svc.default_workspace), "ephemeral": True, "daybreakEnabled": flag},
                session,
            )
        assert exc_eph.value.code == INVALID_REQUEST
        assert exc_eph.value.message == "daybreakEnabled is not supported for ephemeral threads"

    # Ephemeral thread with explicit null is allowed and serializes daybreakEnabled as null
    # (codex-rs protocol/v2/thread_data.rs:290-292).
    eph_null = await svc.handle_thread_start(
        {"cwd": str(svc.default_workspace), "ephemeral": True, "daybreakEnabled": None},
        session,
    )
    assert "daybreakEnabled" in eph_null["thread"]
    assert eph_null["thread"]["daybreakEnabled"] is None

    # Non-ephemeral threads persist True and False, expose via thread/read, and inherit on fork.
    for flag in (True, False):
        started = await svc.handle_thread_start(
            {"cwd": str(svc.default_workspace), "daybreakEnabled": flag},
            session,
        )
        tid = started["thread"]["id"]
        assert started["thread"]["daybreakEnabled"] is flag

        read = await svc.handle_thread_read({"threadId": tid}, session)
        assert read["thread"]["daybreakEnabled"] is flag

        forked = await svc.handle_thread_fork({"threadId": tid}, session)
        assert forked["thread"]["daybreakEnabled"] is flag

    # History-only resume (_create_thread_session with supplied_history) strips daybreakEnabled.
    resumed_rec, _cfg, _sources = await svc._create_thread_session(
        {"cwd": str(svc.default_workspace), "daybreakEnabled": True},
        supplied_history=[],
    )
    assert "daybreak_enabled" not in (resumed_rec.context_snapshot or {})


# ---------------------------------------------------------------------------
# 3. turn/start & turn/steer managed model_provider enforcement
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_turn_start_enforces_managed_model_provider_requirement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DeferredSession()
    rec = _seed_thread(svc, model_selection={"provider": "openai", "model": "gpt-5.4"})
    svc._loaded_threads[rec.id] = 60

    _install_required_provider(monkeypatch, svc.default_workspace, "anthropic")

    with pytest.raises(JsonRpcError) as exc_saved:
        await svc.handle_turn_start(
            {"threadId": rec.id, "input": [{"type": "text", "text": "hello"}]},
            session,
        )
    assert exc_saved.value.code == INVALID_REQUEST
    assert exc_saved.value.data == {
        "type": "modelProviderPolicyConflict",
        "modelProvider": "openai",
        "requiredModelProvider": "anthropic",
    }
    assert svc._active_turn_ids_for(rec.id) == ()

    # Fallback config provider is also enforced when thread has no saved provider.
    rec_empty = _seed_thread(svc, model_selection={})
    svc._loaded_threads[rec_empty.id] = 60
    _install_required_provider(
        monkeypatch, svc.default_workspace, "anthropic", default_provider="openai"
    )
    with pytest.raises(JsonRpcError) as exc_fallback:
        await svc.handle_turn_start(
            {"threadId": rec_empty.id, "input": [{"type": "text", "text": "hello"}]},
            session,
        )
    assert exc_fallback.value.code == INVALID_REQUEST
    assert exc_fallback.value.data == {
        "type": "modelProviderPolicyConflict",
        "modelProvider": "openai",
        "requiredModelProvider": "anthropic",
    }

    # Matching provider passes policy check (proceeds to input validation).
    _install_required_provider(monkeypatch, svc.default_workspace, "openai")
    with pytest.raises(JsonRpcError) as exc_after_policy:
        await svc.handle_turn_start(
            {"threadId": rec.id, "input": [{"type": "image", "url": "https://example.com/x.png"}]},
            session,
        )
    assert exc_after_policy.value.code == INVALID_REQUEST
    assert exc_after_policy.value.data is None
    assert exc_after_policy.value.message == (
        "remote image URLs are not supported; use an inline data URL instead"
    )


@pytest.mark.asyncio
async def test_turn_steer_enforces_managed_model_provider_requirement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DeferredSession()
    svc._sessions.add(session)

    # Unloaded unknown thread still reports `thread not found` before config check.
    missing_id = "67e55044-10b1-426f-9247-bb680e5fe0c9"
    with pytest.raises(JsonRpcError) as exc_missing:
        await svc.handle_turn_steer(
            {"threadId": missing_id, "expectedTurnId": "turn_1", "input": "hi"},
            session,
        )
    assert exc_missing.value.code == INVALID_REQUEST
    assert exc_missing.value.message == f"thread not found: {missing_id}"

    # Active turn on conflicting provider is rejected before expectedTurnId/input checks.
    rec = _seed_thread(svc, model_selection={"provider": "openai", "model": "gpt-5.4"})
    svc._loaded_threads[rec.id] = 60
    active = ActiveTurn(
        thread_id=rec.id,
        turn_id="turn_live",
        cancel_event=asyncio.Event(),
        accepting_steer=True,
        cwd=svc.default_workspace,
    )
    active.turn_input_queue.begin_turn("turn_live")
    svc._active_turns[(rec.id, "turn_live")] = active

    _install_required_provider(monkeypatch, svc.default_workspace, "anthropic")
    with pytest.raises(JsonRpcError) as exc_conflict:
        await svc.handle_turn_steer(
            {"threadId": rec.id, "expectedTurnId": "", "input": "steer"},
            session,
        )
    assert exc_conflict.value.code == INVALID_REQUEST
    assert exc_conflict.value.data == {
        "type": "modelProviderPolicyConflict",
        "modelProvider": "openai",
        "requiredModelProvider": "anthropic",
    }
    assert active.steer_queue == []

    # Matching provider passes policy check and enqueues the steer command.
    _install_required_provider(monkeypatch, svc.default_workspace, "openai")
    result = await svc.handle_turn_steer(
        {"threadId": rec.id, "expectedTurnId": "turn_live", "input": [{"type": "text", "text": "steer"}]},
        session,
    )
    assert result == {"turnId": "turn_live"}
    assert active.steer_queue == ["steer"]


# ---------------------------------------------------------------------------
# 4. thread/fork attachToSource requires a paginated parent
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_fork_attach_to_source_requires_paginated_parent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DeferredSession()

    legacy_parent = _seed_thread(svc, history_mode="legacy")
    with pytest.raises(JsonRpcError) as exc_legacy:
        await svc.handle_thread_fork(
            {"threadId": legacy_parent.id, "attachToSource": True},
            session,
        )
    assert exc_legacy.value.code == INVALID_REQUEST
    assert exc_legacy.value.message == "attachToSource requires a paginated parent"

    paginated_parent = _seed_thread(svc, history_mode="paginated")
    forked = await svc.handle_thread_fork(
        {"threadId": paginated_parent.id, "attachToSource": True},
        session,
    )
    assert forked["thread"]["id"] != paginated_parent.id
