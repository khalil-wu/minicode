"""Batch 34 parity tests: goal Feature::Goals order, queue remote URL validation, realtime ExistingCall pre-check.

Upstream references audited directly under /Volumes/D/MiniCode/.tmp/codex-src/codex-rs:
- codex-rs/app-server/src/request_processors/thread_goal_processor.rs:133-165 (`thread_goal_set_inner`)
- codex-rs/app-server/src/request_processors/thread_queue_processor.rs:78-145 (`add`, `update`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:23-38 (`validate_user_input_image_urls`)
- codex-rs/app-server/src/request_processors/turn_processor.rs:1244-1290 (`thread_realtime_start_inner`)
- codex-rs/app-server/src/image_url.rs:1-8 (`is_remote_image_url`)
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository

_REMOTE_IMAGE_URL_ERROR = (
    "remote image URLs are not supported; use an inline data URL instead"
)
_MISSING_THREAD_ID = "conv_missing_batch34"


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


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    repo = ConversationRepository(tmp_path / "conversations")
    return AppServerService(repository=repo, default_workspace=ws)


def _create_thread(
    svc: AppServerService,
    *,
    title: str = "Thread",
    ephemeral: bool = False,
    archived: bool = False,
    cwd: Path | None = None,
) -> Any:
    workspace = str(cwd if cwd is not None else svc.default_workspace)
    rec = svc.repository.create_conversation(
        title=title,
        workspace_root=workspace,
        execution_cwd=workspace,
        ephemeral=ephemeral,
    )
    if archived:
        svc.repository.set_archived(rec.id, True)
        rec = svc.repository.get_conversation(rec.id)
    return rec


def _create_spawned_v2_child(svc: AppServerService) -> Any:
    parent = _create_thread(svc, title="Parent")
    child = svc.repository.create_conversation(
        title="Spawned Child",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        parent_conversation_id=parent.id,
        thread_source="subAgentThreadSpawn",
        context_snapshot={"multi_agent_version": "v2"},
    )
    svc._loaded_threads[child.id] = 60
    return child


# ---------------------------------------------------------------------------
# Site 1: thread_goal_processor.rs:138-140 (Feature::Goals before thread checks)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_goal_set_checks_goals_feature_before_thread_persistence_and_archived(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    monkeypatch.setenv("MINICODE_FEATURE_GOALS", "false")
    svc = _make_service(tmp_path)
    session = _DummySession()
    try:
        ephemeral = _create_thread(svc, title="Ephemeral", ephemeral=True)
        archived = _create_thread(svc, title="Archived", archived=True)
        subagent = _create_spawned_v2_child(svc)

        repo_calls: list[str] = []
        orig_get = svc.repository.get_conversation

        def _spy_get(tid: str) -> Any:
            repo_calls.append(tid)
            return orig_get(tid)

        monkeypatch.setattr(svc.repository, "get_conversation", _spy_get)

        cases: list[dict[str, Any]] = [
            {"objective": "missing thread id"},
            {"threadId": "", "objective": "blank thread id"},
            {"threadId": _MISSING_THREAD_ID, "objective": "unknown thread"},
            {"threadId": ephemeral.id, "objective": "ephemeral thread"},
            {"threadId": archived.id, "objective": "archived thread"},
            {"threadId": subagent.id, "objective": "v2 subagent thread"},
        ]
        for params in cases:
            with pytest.raises(JsonRpcError) as exc_info:
                await svc.handle_thread_goal_set(params, session)  # type: ignore[arg-type]
            assert exc_info.value.code == INVALID_REQUEST
            assert exc_info.value.message == "goals feature is disabled"

        assert repo_calls == []
    finally:
        await svc.shutdown()


@pytest.mark.asyncio
async def test_thread_goal_set_enabled_globally_still_enforces_workspace_flag_and_guards(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    monkeypatch.setenv("MINICODE_FEATURE_GOALS", "true")
    svc = _make_service(tmp_path)
    session = _DummySession()
    try:
        # Normal persisted thread succeeds when goals feature is enabled.
        normal = _create_thread(svc, title="Normal")
        res = await svc.handle_thread_goal_set(
            {"threadId": normal.id, "objective": "Ship Batch 34"},
            session,  # type: ignore[arg-type]
        )
        assert res["goal"]["objective"] == "Ship Batch 34"
        assert res["goal"]["status"] == "active"

        # Existing guards still apply when feature flag is enabled.
        with pytest.raises(JsonRpcError) as exc_missing:
            await svc.handle_thread_goal_set({"threadId": _MISSING_THREAD_ID, "objective": "x"}, session)  # type: ignore[arg-type]
        assert exc_missing.value.code == INVALID_PARAMS

        archived = _create_thread(svc, title="Archived", archived=True)
        with pytest.raises(JsonRpcError) as exc_arch:
            await svc.handle_thread_goal_set({"threadId": archived.id, "objective": "x"}, session)  # type: ignore[arg-type]
        assert exc_arch.value.code == INVALID_REQUEST
        assert "Archived conversations" in exc_arch.value.message

        # Thread whose own workspace disables goals is still rejected via per-workspace load_config.
        other_ws = tmp_path / "other_ws"
        other_ws.mkdir(parents=True, exist_ok=True)
        other_thread = _create_thread(svc, title="OtherWs", cwd=other_ws)
        from backend.app_server import service as svc_mod

        orig_load = svc_mod.load_config
        seen_cwds: list[Path] = []

        def _fake_load_config(*, cwd: Path | None = None, resolve_credentials: bool = False) -> Any:
            resolved = Path(cwd) if cwd is not None else Path(svc.default_workspace)
            seen_cwds.append(resolved.resolve())
            cfg = orig_load(cwd=cwd, resolve_credentials=resolve_credentials)
            if resolved.resolve() == other_ws.resolve():
                object.__setattr__(
                    cfg,
                    "feature_flags",
                    type("DisabledGoals", (), {"enabled": staticmethod(lambda name: False if name == "goals" else cfg.feature_flags.enabled(name))})(),
                )
            return cfg

        monkeypatch.setattr(svc_mod, "load_config", _fake_load_config)
        with pytest.raises(JsonRpcError) as exc_ws:
            await svc.handle_thread_goal_set({"threadId": other_thread.id, "objective": "x"}, session)  # type: ignore[arg-type]
        assert exc_ws.value.code == INVALID_REQUEST
        assert exc_ws.value.message == "goals feature is disabled"
        assert seen_cwds == [Path(svc.default_workspace).resolve(), other_ws.resolve()]

        # Same workspace avoids double load_config calls.
        seen_cwds.clear()
        updated = await svc.handle_thread_goal_set(
            {"threadId": normal.id, "objective": "Updated once"},
            session,  # type: ignore[arg-type]
        )
        assert updated["goal"]["objective"] == "Updated once"
        assert seen_cwds == [Path(svc.default_workspace).resolve()]
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# Site 2: thread_queue_processor.rs:81,139 (remote image URL before require_thread)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "remote_item",
    [
        {"type": "image", "url": "https://example.com/a.png"},
        {"type": "image", "url": "http://example.com/a.png"},
        {"type": "image", "url": "HTTPS://example.com/a.png"},
        {"type": "input_image", "image_url": {"url": "https://example.com/b.png"}},
        {"type": "image_url", "imageUrl": "http://example.com/c.png"},
    ],
)
async def test_thread_queue_add_and_update_validate_remote_image_urls_before_require_thread(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, remote_item: dict[str, Any]
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    try:
        ephemeral = _create_thread(svc, title="Ephemeral", ephemeral=True)
        subagent = _create_spawned_v2_child(svc)

        require_calls: list[dict[str, Any]] = []
        orig_require = svc._require_existing_thread

        async def _spy_require(params: Any, *args: Any, **kwargs: Any) -> str:
            require_calls.append(dict(params))
            return await orig_require(params, *args, **kwargs)

        monkeypatch.setattr(svc, "_require_existing_thread", _spy_require)

        for tid in ("", _MISSING_THREAD_ID, ephemeral.id, subagent.id):
            with pytest.raises(JsonRpcError) as exc_add:
                await svc.handle_thread_queue_add(
                    {
                        "threadId": tid,
                        "clientUserMessageId": "msg-1",
                        "input": [{"type": "text", "text": "check"}, remote_item],
                    },
                    session,  # type: ignore[arg-type]
                )
            assert exc_add.value.code == INVALID_REQUEST
            assert exc_add.value.message == _REMOTE_IMAGE_URL_ERROR

            with pytest.raises(JsonRpcError) as exc_upd:
                await svc.handle_thread_queue_update(
                    {
                        "threadId": tid,
                        "queuedSubmissionId": "q-1",
                        "input": [remote_item],
                    },
                    session,  # type: ignore[arg-type]
                )
            assert exc_upd.value.code == INVALID_REQUEST
            assert exc_upd.value.message == _REMOTE_IMAGE_URL_ERROR

        assert require_calls == []
    finally:
        await svc.shutdown()


@pytest.mark.asyncio
async def test_thread_queue_add_and_update_preserve_client_id_check_and_allow_inline_data_url(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    try:
        # Serde-equivalent required field check runs before remote URL validation on add.
        with pytest.raises(JsonRpcError) as exc_missing_id:
            await svc.handle_thread_queue_add(
                {
                    "threadId": _MISSING_THREAD_ID,
                    "input": [{"type": "image", "url": "https://example.com/a.png"}],
                },
                session,  # type: ignore[arg-type]
            )
        assert exc_missing_id.value.code == INVALID_REQUEST
        assert "clientUserMessageId" in exc_missing_id.value.message

        # Inline data URL passes pre-check and reaches require_existing_thread (and succeeds on valid thread).
        thread = _create_thread(svc, title="Valid")
        inline_input = [{"type": "image", "url": "data:image/png;base64,iVBORw0KGgo="}]
        added = await svc.handle_thread_queue_add(
            {
                "threadId": thread.id,
                "clientUserMessageId": "msg-data-url",
                "input": inline_input,
            },
            session,  # type: ignore[arg-type]
        )
        qid = added["queuedSubmission"]["id"]
        assert added["queuedSubmission"]["input"] == inline_input

        updated = await svc.handle_thread_queue_update(
            {
                "threadId": thread.id,
                "queuedSubmissionId": qid,
                "input": [{"type": "localImage", "path": "/Volumes/D/nonexistent-fixture.png"}],
            },
            session,  # type: ignore[arg-type]
        )
        assert updated["queuedSubmission"]["id"] == qid

        # Non-remote failure on missing thread proves safe input bypassed remote-URL rejection.
        with pytest.raises(JsonRpcError) as exc_missing_thread:
            await svc.handle_thread_queue_update(
                {
                    "threadId": _MISSING_THREAD_ID,
                    "queuedSubmissionId": "q-1",
                    "input": inline_input,
                },
                session,  # type: ignore[arg-type]
            )
        assert exc_missing_thread.value.code == INVALID_PARAMS
        assert exc_missing_thread.value.message == f"Thread not found: {_MISSING_THREAD_ID}"
    finally:
        await svc.shutdown()


# ---------------------------------------------------------------------------
# Site 3: turn_processor.rs:1250-1278 (ExistingCall pre-check before load_thread)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("extra_params", "expected_option"),
    [
        ({"includeStartupContext": True}, "includeStartupContext"),
        ({"prompt": "hi"}, "prompt"),
        ({"prompt": ""}, "prompt"),
        ({"prompt": None}, "prompt"),
        ({"initialItems": [{"role": "user", "text": "hello"}]}, "initialItems"),
        ({"model": "gpt-realtime-1.5"}, "model"),
        ({"voice": "cove"}, "voice"),
        ({"delegationAckFiller": "One moment"}, "delegationAckFiller"),
        # Upstream if/else-if precedence order:
        (
            {
                "includeStartupContext": True,
                "prompt": "hi",
                "initialItems": [{"role": "user", "text": "hello"}],
                "model": "m",
                "voice": "v",
                "delegationAckFiller": "f",
            },
            "includeStartupContext",
        ),
        (
            {
                "includeStartupContext": False,
                "prompt": "hi",
                "initialItems": [{"role": "user", "text": "hello"}],
                "model": "m",
                "voice": "v",
                "delegationAckFiller": "f",
            },
            "prompt",
        ),
        (
            {
                "includeStartupContext": False,
                "prompt": None,
                "initialItems": [{"role": "user", "text": "hello"}],
            },
            "prompt",
        ),
        (
            {
                "initialItems": [{"role": "user", "text": "hello"}],
                "model": "m",
                "voice": "v",
                "delegationAckFiller": "f",
            },
            "initialItems",
        ),
        (
            {"initialItems": [], "model": "m", "voice": "v", "delegationAckFiller": "f"},
            "model",
        ),
        ({"voice": "v", "delegationAckFiller": "f"}, "voice"),
    ],
)
async def test_thread_realtime_start_existing_call_rejects_unsupported_options_before_load_thread(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    extra_params: dict[str, Any],
    expected_option: str,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    try:
        archived = _create_thread(svc, title="Archived", archived=True)
        subagent = _create_spawned_v2_child(svc)

        require_calls: list[dict[str, Any]] = []
        orig_require = svc._require_existing_thread

        async def _spy_require(params: Any, *args: Any, **kwargs: Any) -> str:
            require_calls.append(dict(params))
            return await orig_require(params, *args, **kwargs)

        monkeypatch.setattr(svc, "_require_existing_thread", _spy_require)

        for tid in ("", _MISSING_THREAD_ID, archived.id, subagent.id):
            params = {
                "threadId": tid,
                "outputModality": "audio",
                "transport": {"type": "existingCall", "callId": "call_fixture_1"},
                **extra_params,
            }
            with pytest.raises(JsonRpcError) as exc_info:
                await svc.handle_thread_realtime_start(params, session)  # type: ignore[arg-type]
            assert exc_info.value.code == INVALID_REQUEST
            assert exc_info.value.message == f"existingCall transport does not support {expected_option}"

        assert require_calls == []
    finally:
        await svc.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "params_override",
    [
        {"transport": {"type": "existingCall", "callId": "c1"}, "includeStartupContext": False},
        {"transport": {"type": "existingCall", "callId": "c1"}, "includeStartupContext": None},
        {"transport": {"type": "existingCall", "callId": "c1"}, "includeStartupContext": 1},
        {"transport": {"type": "existingCall", "callId": "c1"}},
        {"transport": {"type": "existingCall", "callId": "c1"}, "initialItems": []},
        {
            "transport": {"type": "existingCall", "callId": "c1"},
            "model": None,
            "voice": None,
            "delegationAckFiller": None,
        },
        {
            "transport": {"type": "websocket"},
            "includeStartupContext": True,
            "prompt": "allowed on websocket",
            "initialItems": [{"role": "user", "text": "hello"}],
            "model": "gpt-realtime-1.5",
            "voice": "cove",
            "delegationAckFiller": "One moment",
        },
        {
            "transport": {"type": "webrtc", "sdp": "v=0"},
            "includeStartupContext": True,
            "prompt": "allowed on webrtc",
        },
        {
            "includeStartupContext": True,
            "prompt": "allowed when transport omitted",
        },
    ],
)
async def test_thread_realtime_start_allows_valid_existing_call_and_other_transports_to_reach_load_thread(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    params_override: dict[str, Any],
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    try:
        missing_id = _MISSING_THREAD_ID
        require_calls: list[str] = []
        orig_require = svc._require_existing_thread

        async def _spy_require(params: Any, *args: Any, **kwargs: Any) -> str:
            require_calls.append(str(params.get("threadId")))
            return await orig_require(params, *args, **kwargs)

        monkeypatch.setattr(svc, "_require_existing_thread", _spy_require)

        with pytest.raises(JsonRpcError) as exc_info:
            await svc.handle_thread_realtime_start(
                {"threadId": missing_id, "outputModality": "audio", **params_override},
                session,  # type: ignore[arg-type]
            )
        assert exc_info.value.code == INVALID_PARAMS
        assert exc_info.value.message == f"Thread not found: {missing_id}"
        assert require_calls == [missing_id]
    finally:
        await svc.shutdown()
