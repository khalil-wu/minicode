"""Batch 36 W6 parity tests: App-Server protocol / streaming / queue / goal / realtime Wave 2.

Upstream references audited directly under /Volumes/D/MiniCode/.tmp/codex-src/codex-rs:
- codex-rs/app-server/src/image_url.rs:1-8 (`REMOTE_IMAGE_URL_ERROR`, `is_remote_image_url`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:169,297
  (`validate_user_input_image_urls` before `load_thread` on `turn/start` & `turn/steer`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:562-627
  (`turn/start` combined `input` + `toolOutput` char limit before `validate_response_item_image_urls`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:1089-1102
  (`turn/steer` `validate_v2_input_limit` after `expectedTurnId` and before `steer_turn`)
- codex-rs/app-server/src/request_processors/thread_queue_processor.rs:81
  (`thread/queue/enqueue` remote image URL pre-check before `require_thread`)
- codex-rs/app-server/src/request_processors/thread_goal_processor.rs:150-169
  (`thread/goal/set` managed `model_provider` policy check only for active resulting status on loaded thread)
- codex-rs/app-server-protocol/src/protocol/v2/realtime.rs:250-257 & turn_processor.rs:1257
  (`existingCall` double-option `"prompt" in params`)
"""
from __future__ import annotations

import asyncio
from dataclasses import replace as dc_replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import backend.app_server.service as service_mod
from backend.app_server.protocol import (
    INPUT_TOO_LARGE_ERROR_CODE,
    INVALID_PARAMS,
    INVALID_REQUEST,
    MAX_USER_INPUT_TEXT_CHARS,
    JsonRpcError,
)
from backend.app_server.service import ActiveTurn, AppServerService
from backend.app_server.turn_bridge import (
    REMOTE_IMAGE_URL_ERROR,
    is_remote_http_image_url,
    validate_user_input_image_urls,
)
from backend.config import load_config
from backend.conversations.repository import ConversationRepository

_EXPECTED_REMOTE_ERROR = "remote image URLs are not supported; use an inline data URL instead"
_MISSING_THREAD_ID = "conv_missing_b36w6_0001"


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []
        self._closed = False

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


def _isolate_settings_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", "file")
    monkeypatch.setenv("CODEX_CREDENTIALS_STORE", "file")
    monkeypatch.setenv("MINICODE_FEATURE_GOALS", "true")


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    return AppServerService(
        repository=ConversationRepository(tmp_path / "conversations"),
        default_workspace=ws,
    )


def _create_thread(
    svc: AppServerService,
    *,
    title: str = "Thread",
    archived: bool = False,
    model_selection: dict[str, str] | None = None,
) -> Any:
    rec = svc.repository.create_conversation(
        title=title,
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection=model_selection or {},
    )
    if archived:
        svc.repository.set_archived(rec.id, True)
        rec = svc.repository.get_conversation(rec.id)
    return rec


def _install_required_provider(
    monkeypatch: pytest.MonkeyPatch,
    cwd: Path,
    required_provider: str,
) -> None:
    base_cfg = load_config(cwd=cwd)
    fake_requirements = SimpleNamespace(
        value_for=lambda key: required_provider if key == "model_provider" else None
    )
    fake_stack = SimpleNamespace(requirements=fake_requirements, effective_config=lambda: {})
    policy_cfg = dc_replace(base_cfg, config_layer_stack=fake_stack)
    monkeypatch.setattr(service_mod, "load_config", lambda cwd=None, **_kw: policy_cfg)


# ---------------------------------------------------------------------------
# 1. image_url.rs:1-8 exact scheme check & REMOTE_IMAGE_URL_ERROR
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw_url", "expected"),
    [
        ("http://example.com/a.png", True),
        ("https://example.com/a.png", True),
        ("HTTP://example.com/a.png", True),
        ("HtTpS://example.com/a.png", True),
        ("http:example.com/a.png", True),
        ("https:example.com/a.png", True),
        ("HTTP:opaque", True),
        ("data:image/png;base64,iVBORw0KGgo=", False),
        ("ftp://example.com/a.png", False),
        ("httpfoo:bar", False),
        ("/Volumes/D/local.png", False),
        ("not-a-url", False),
        ("", False),
        (None, False),
    ],
)
def test_is_remote_http_image_url_matches_image_url_rs_scheme_check(
    raw_url: Any, expected: bool
) -> None:
    assert REMOTE_IMAGE_URL_ERROR == _EXPECTED_REMOTE_ERROR
    assert is_remote_http_image_url(raw_url) is expected


@pytest.mark.parametrize(
    "remote_url",
    [
        "http://example.com/a.png",
        "HTTPS://example.com/a.png",
        "http:opaque-image",
        "https:opaque-image",
    ],
)
def test_validate_user_input_image_urls_raises_exact_upstream_message(remote_url: str) -> None:
    with pytest.raises(ValueError) as exc_info:
        validate_user_input_image_urls([{"type": "image", "url": remote_url}])
    assert str(exc_info.value) == _EXPECTED_REMOTE_ERROR


# ---------------------------------------------------------------------------
# 2. turn/start & turn/steer remote image URL check before load_thread
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_turn_start_and_steer_validate_remote_image_urls_before_thread_lookup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    svc._sessions.add(session)  # type: ignore[arg-type]
    try:
        archived = _create_thread(svc, title="Archived", archived=True)
        get_calls: list[str] = []
        orig_get = svc.repository.get_conversation

        def _spy_get(tid: str) -> Any:
            get_calls.append(tid)
            return orig_get(tid)

        monkeypatch.setattr(svc.repository, "get_conversation", _spy_get)
        remote_input = [{"type": "image", "url": "HTTP:example.com/precheck.png"}]

        for tid in ("", _MISSING_THREAD_ID, archived.id):
            with pytest.raises(JsonRpcError) as start_exc:
                await svc.handle_turn_start(
                    {"threadId": tid, "input": remote_input},
                    session,  # type: ignore[arg-type]
                )
            assert start_exc.value.code == INVALID_REQUEST
            assert start_exc.value.message == _EXPECTED_REMOTE_ERROR
            assert start_exc.value.data is None

            with pytest.raises(JsonRpcError) as steer_exc:
                await svc.handle_turn_steer(
                    {"threadId": tid, "expectedTurnId": "", "input": remote_input},
                    session,  # type: ignore[arg-type]
                )
            assert steer_exc.value.code == INVALID_REQUEST
            assert steer_exc.value.message == _EXPECTED_REMOTE_ERROR
            assert steer_exc.value.data is None

        assert get_calls == []
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 3. turn/steer input char limit order (turn_processor.rs:1089-1102)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_turn_steer_checks_input_size_after_expected_turn_id_and_before_active_checks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    svc._sessions.add(session)  # type: ignore[arg-type]
    try:
        rec = _create_thread(svc, title="SteerSize")
        svc._loaded_threads[rec.id] = 60
        oversized = [{"type": "text", "text": "x" * (MAX_USER_INPUT_TEXT_CHARS + 5)}]

        # Empty expectedTurnId still takes precedence over oversized input.
        with pytest.raises(JsonRpcError) as empty_id_exc:
            await svc.handle_turn_steer(
                {"threadId": rec.id, "expectedTurnId": "", "input": oversized},
                session,  # type: ignore[arg-type]
            )
        assert empty_id_exc.value.code == INVALID_REQUEST
        assert empty_id_exc.value.message == "expectedTurnId must not be empty"

        # When idle, oversized input fails before "no active turn to steer".
        with pytest.raises(JsonRpcError) as idle_exc:
            await svc.handle_turn_steer(
                {"threadId": rec.id, "expectedTurnId": "turn_missing", "input": oversized},
                session,  # type: ignore[arg-type]
            )
        assert idle_exc.value.code == INVALID_PARAMS
        assert idle_exc.value.message == (
            f"Input exceeds the maximum length of {MAX_USER_INPUT_TEXT_CHARS} characters."
        )
        assert idle_exc.value.data == {
            "input_error_code": INPUT_TOO_LARGE_ERROR_CODE,
            "actual_chars": MAX_USER_INPUT_TEXT_CHARS + 5,
            "max_chars": MAX_USER_INPUT_TEXT_CHARS,
        }

        # When a non-steerable review turn is active, oversized input fails before activeTurnNotSteerable.
        review_turn = ActiveTurn(
            thread_id=rec.id,
            turn_id="turn_review",
            cancel_event=asyncio.Event(),
            accepting_steer=False,
            task_kind="review",
            cwd=svc.default_workspace,
        )
        svc._active_turns[(rec.id, "turn_review")] = review_turn
        try:
            with pytest.raises(JsonRpcError) as review_exc:
                await svc.handle_turn_steer(
                    {"threadId": rec.id, "expectedTurnId": "turn_review", "input": oversized},
                    session,  # type: ignore[arg-type]
                )
            assert review_exc.value.code == INVALID_PARAMS
            assert review_exc.value.message == (
                f"Input exceeds the maximum length of {MAX_USER_INPUT_TEXT_CHARS} characters."
            )
            assert review_exc.value.data == {
                "input_error_code": INPUT_TOO_LARGE_ERROR_CODE,
                "actual_chars": MAX_USER_INPUT_TEXT_CHARS + 5,
                "max_chars": MAX_USER_INPUT_TEXT_CHARS,
            }
        finally:
            svc._active_turns.pop((rec.id, "turn_review"), None)
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 4. turn/start toolOutput char limit before image URL check (turn_processor.rs:572-627)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_turn_start_counts_tool_output_chars_before_response_item_image_urls(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    svc._sessions.add(session)  # type: ignore[arg-type]
    try:
        rec = _create_thread(svc, title="ToolOutputSize")
        svc._loaded_threads[rec.id] = 60

        # String toolOutput body over limit.
        with pytest.raises(JsonRpcError) as text_exc:
            await svc.handle_turn_start(
                {
                    "threadId": rec.id,
                    "input": [],
                    "toolOutput": {
                        "name": "big_tool",
                        "callId": "call_1",
                        "output": "a" * (MAX_USER_INPUT_TEXT_CHARS + 3),
                    },
                },
                session,  # type: ignore[arg-type]
            )
        assert text_exc.value.code == INVALID_PARAMS
        assert text_exc.value.data == {
            "input_error_code": INPUT_TOO_LARGE_ERROR_CODE,
            "actual_chars": MAX_USER_INPUT_TEXT_CHARS + 3,
            "max_chars": MAX_USER_INPUT_TEXT_CHARS,
        }

        # ContentItems toolOutput with BOTH oversized text AND remote image URL:
        # size check (line 592) takes precedence over validate_response_item_image_urls (line 627).
        with pytest.raises(JsonRpcError) as both_exc:
            await svc.handle_turn_start(
                {
                    "threadId": rec.id,
                    "input": [],
                    "toolOutput": {
                        "name": "big_img_tool",
                        "callId": "call_2",
                        "output": [
                            {"type": "input_text", "text": "b" * (MAX_USER_INPUT_TEXT_CHARS + 1)},
                            {"type": "input_image", "image_url": "https://example.com/x.png"},
                        ],
                    },
                },
                session,  # type: ignore[arg-type]
            )
        assert both_exc.value.code == INVALID_PARAMS
        assert both_exc.value.data == {
            "input_error_code": INPUT_TOO_LARGE_ERROR_CODE,
            "actual_chars": MAX_USER_INPUT_TEXT_CHARS + 1,
            "max_chars": MAX_USER_INPUT_TEXT_CHARS,
        }

        # Empty name still takes precedence over oversized toolOutput.
        with pytest.raises(JsonRpcError) as name_exc:
            await svc.handle_turn_start(
                {
                    "threadId": rec.id,
                    "input": [],
                    "toolOutput": {
                        "name": "",
                        "output": "c" * (MAX_USER_INPUT_TEXT_CHARS + 1),
                    },
                },
                session,  # type: ignore[arg-type]
            )
        assert name_exc.value.code == INVALID_REQUEST
        assert name_exc.value.message == "`toolOutput.name` must not be empty"
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 5. thread/queue/add validates remote image URLs before require_thread
#    (dormant handle_thread_queue_enqueue alias retired in cb01e4d02)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_queue_enqueue_rejects_remote_image_url_before_thread_lookup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    try:
        assert not hasattr(svc, "handle_thread_queue_enqueue")
        thread = _create_thread(svc, title="QueueAdd")
        require_calls: list[dict[str, Any]] = []
        orig_require = svc._require_existing_thread

        async def _spy_require(params: Any, *args: Any, **kwargs: Any) -> str:
            require_calls.append(dict(params))
            return await orig_require(params, *args, **kwargs)

        monkeypatch.setattr(svc, "_require_existing_thread", _spy_require)

        for tid in (_MISSING_THREAD_ID, thread.id):
            with pytest.raises(JsonRpcError) as exc_info:
                await svc.handle_thread_queue_add(
                    {
                        "threadId": tid,
                        "clientUserMessageId": "msg-queue-remote-img",
                        "input": [{"type": "image", "url": "https://example.com/enqueued.png"}],
                    },
                    session,  # type: ignore[arg-type]
                )
            assert exc_info.value.code == INVALID_REQUEST
            assert exc_info.value.message == _EXPECTED_REMOTE_ERROR

        assert require_calls == []
        assert svc._queued_messages.get(thread.id, []) == []
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 6. thread/goal/set enforces managed model_provider only for active status on loaded thread
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_goal_set_enforces_provider_policy_only_when_active_on_loaded_thread(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    try:
        rec = _create_thread(
            svc,
            title="GoalPolicy",
            model_selection={"provider": "openai", "model": "gpt-5.4"},
        )
        # Seed an active goal while provider matches policy.
        seeded = await svc.handle_thread_goal_set(
            {"threadId": rec.id, "objective": "Initial goal"},
            session,  # type: ignore[arg-type]
        )
        assert seeded["goal"]["status"] == "active"

        # Enforce conflicting managed provider requirement.
        _install_required_provider(monkeypatch, svc.default_workspace, "anthropic")

        # Unloaded thread is allowed (upstream only checks loaded thread_manager.get_thread).
        unloaded_upd = await svc.handle_thread_goal_set(
            {"threadId": rec.id, "objective": "Unloaded update"},
            session,  # type: ignore[arg-type]
        )
        assert unloaded_upd["goal"]["objective"] == "Unloaded update"

        # Loaded thread rejects active goal mutations (implicit active or explicit active).
        svc._loaded_threads[rec.id] = 60
        for params in (
            {"threadId": rec.id, "objective": "Blocked implicit active"},
            {"threadId": rec.id, "status": "active", "objective": "Blocked explicit active"},
        ):
            with pytest.raises(JsonRpcError) as exc_conflict:
                await svc.handle_thread_goal_set(params, session)  # type: ignore[arg-type]
            assert exc_conflict.value.code == INVALID_REQUEST
            assert exc_conflict.value.data == {
                "type": "modelProviderPolicyConflict",
                "modelProvider": "openai",
                "requiredModelProvider": "anthropic",
            }

        # Stopping/pausing a goal remains allowed after managed policy changes.
        paused = await svc.handle_thread_goal_set(
            {"threadId": rec.id, "status": "paused"},
            session,  # type: ignore[arg-type]
        )
        assert paused["goal"]["status"] == "paused"

        # Updating objective on an already-paused goal (resulting status != active) stays allowed.
        paused_upd = await svc.handle_thread_goal_set(
            {"threadId": rec.id, "objective": "Edited while paused"},
            session,  # type: ignore[arg-type]
        )
        assert paused_upd["goal"]["status"] == "paused"
        assert paused_upd["goal"]["objective"] == "Edited while paused"

        # Invalid status still returns INVALID_PARAMS.
        with pytest.raises(JsonRpcError) as bad_status:
            await svc.handle_thread_goal_set(
                {"threadId": rec.id, "status": "notAStatus"},
                session,  # type: ignore[arg-type]
            )
        assert bad_status.value.code == INVALID_PARAMS
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# 7. thread/realtime/start existingCall double-option prompt check
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_realtime_start_existing_call_rejects_null_prompt_allows_omitted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    try:
        with pytest.raises(JsonRpcError) as null_exc:
            await svc.handle_thread_realtime_start(
                {
                    "threadId": _MISSING_THREAD_ID,
                    "outputModality": "audio",
                    "transport": {"type": "existingCall", "callId": "call_b36"},
                    "prompt": None,
                },
                session,  # type: ignore[arg-type]
            )
        assert null_exc.value.code == INVALID_REQUEST
        assert null_exc.value.message == "existingCall transport does not support prompt"

        with pytest.raises(JsonRpcError) as omitted_exc:
            await svc.handle_thread_realtime_start(
                {
                    "threadId": _MISSING_THREAD_ID,
                    "outputModality": "audio",
                    "transport": {"type": "existingCall", "callId": "call_b36"},
                },
                session,  # type: ignore[arg-type]
            )
        assert omitted_exc.value.code == INVALID_PARAMS
        assert omitted_exc.value.message == f"Thread not found: {_MISSING_THREAD_ID}"
    finally:
        await svc.shutdown()
