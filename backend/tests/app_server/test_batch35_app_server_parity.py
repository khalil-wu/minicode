"""Batch 35 W6 parity tests for App-Server protocol, queue, image URL, and realtime semantics.

Covers upstream codex-rs contracts:
- codex-rs/app-server/src/request_processors/thread_goal_processor.rs:258-260,280-282
  (`thread/goal/get` and `thread/goal/clear` Feature::Goals pre-check order)
- codex-rs/app-server/src/image_url.rs:1-2 & turn_processor.rs:40-78
  (`validate_response_item_image_urls` exact REMOTE_IMAGE_URL_ERROR & INVALID_REQUEST)
- codex-rs/app-server-protocol/src/protocol/v2/realtime.rs:250-257 & turn_processor.rs:1257
  & core/src/realtime_conversation.rs:1561 (double-option `prompt: Some(None)` on existingCall)
- codex-rs/app-server/src/request_processors/thread_queue_processor.rs:150-154,212-227
  & ext/queue/src/service.rs:413-436 (`thread/queue/update` and `thread/queue/start` error codes
  and non-steering active/pending turn guard)
"""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from backend.agent.conversation_query_guard import conversation_query_guards
from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError
from backend.app_server.service import ActiveTurn, AppServerService
from backend.app_server.turn_bridge import validate_response_item_image_urls
from backend.conversations.repository import ConversationRepository
from backend.realtime.protocol import Start
from backend.realtime.transport import RealtimeConfig, RealtimeConnection


_MISSING_THREAD_ID = "conv_missing_b35w6_0001"
_UPSTREAM_REMOTE_IMAGE_URL_ERROR = (
    "remote image URLs are not supported; use an inline data URL instead"
)


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []
        self._closed = False

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


def _isolate_settings_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("MINICODE_HOME", str(tmp_path / "minicode-home"))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex-home"))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg-config"))
    monkeypatch.setenv("MINICODE_CONFIG_PATH", str(tmp_path / "config.toml"))
    monkeypatch.setenv("MINICODE_FEATURE_GOALS", "true")


def _make_service(tmp_path: Path) -> AppServerService:
    repo = ConversationRepository(tmp_path / "store")
    return AppServerService(repository=repo, default_workspace=tmp_path)


def _create_thread(
    svc: AppServerService,
    *,
    title: str = "Thread",
    archived: bool = False,
    workspace_root: Path | None = None,
) -> Any:
    root = str(workspace_root or svc.default_workspace)
    record = svc.repository.create_conversation(
        title=title,
        workspace_root=root,
        execution_cwd=root,
    )
    if archived:
        svc.repository.set_archived(record.id, True)
    return record


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["handle_thread_goal_get", "handle_thread_goal_clear"])
async def test_thread_goal_get_and_clear_gate_on_feature_goals_before_lookup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    method: str,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    try:
        archived = _create_thread(svc, title="Archived", archived=True)
        get_calls: list[str] = []
        orig_get = svc.repository.get_conversation

        def _spy_get(tid: str) -> Any:
            get_calls.append(tid)
            return orig_get(tid)

        monkeypatch.setattr(svc.repository, "get_conversation", _spy_get)
        monkeypatch.setenv("MINICODE_FEATURE_GOALS", "false")

        handler = getattr(svc, method)
        for tid in ("", _MISSING_THREAD_ID, archived.id):
            with pytest.raises(JsonRpcError) as exc_info:
                await handler({"threadId": tid}, session)  # type: ignore[arg-type]
            assert exc_info.value.code == INVALID_REQUEST
            assert exc_info.value.message == "goals feature is disabled"

        assert get_calls == []
    finally:
        await svc.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["handle_thread_goal_get", "handle_thread_goal_clear"])
async def test_thread_goal_get_and_clear_check_per_workspace_feature_flag(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    method: str,
) -> None:
    from backend.app_server import service as svc_mod

    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    other_ws = tmp_path / "other-ws"
    other_ws.mkdir()
    try:
        record = _create_thread(svc, title="WorkspaceDisabled", workspace_root=other_ws)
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
                    type(
                        "DisabledGoals",
                        (),
                        {
                            "enabled": staticmethod(
                                lambda name: False if name == "goals" else cfg.feature_flags.enabled(name)
                            )
                        },
                    )(),
                )
            return cfg

        monkeypatch.setattr(svc_mod, "load_config", _fake_load_config)
        handler = getattr(svc, method)
        with pytest.raises(JsonRpcError) as exc_info:
            await handler({"threadId": record.id}, session)  # type: ignore[arg-type]
        assert exc_info.value.code == INVALID_REQUEST
        assert exc_info.value.message == "goals feature is disabled"
        assert seen_cwds == [Path(svc.default_workspace).resolve(), other_ws.resolve()]
    finally:
        await svc.shutdown()


def test_validate_response_item_image_urls_matches_upstream_error_message() -> None:
    items = [
        {
            "type": "message",
            "role": "user",
            "content": [{"type": "input_image", "image_url": "https://example.com/a.png"}],
        }
    ]
    with pytest.raises(ValueError) as exc_info:
        validate_response_item_image_urls(items)
    assert str(exc_info.value) == _UPSTREAM_REMOTE_IMAGE_URL_ERROR


@pytest.mark.asyncio
async def test_turn_start_tool_output_remote_image_url_returns_invalid_request(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    svc._sessions.add(session)  # type: ignore[arg-type]
    try:
        record = _create_thread(svc, title="ToolOutput")
        svc._loaded_threads[record.id] = 60
        with pytest.raises(JsonRpcError) as exc_info:
            await svc.handle_turn_start(
                {
                    "threadId": record.id,
                    "input": [],
                    "toolOutput": {
                        "name": "fetch_img",
                        "callId": "call_1",
                        "output": [{"type": "input_image", "image_url": "https://example.com/x.png"}],
                    },
                },
                session,  # type: ignore[arg-type]
            )
        assert exc_info.value.code == INVALID_REQUEST
        assert exc_info.value.message == _UPSTREAM_REMOTE_IMAGE_URL_ERROR
    finally:
        await svc.shutdown()


def test_realtime_existing_call_rejects_explicit_null_prompt_like_double_option() -> None:
    config = RealtimeConfig("http://127.0.0.1:1/v1", {}, voice="cove")
    with pytest.raises(ValueError, match="configuration options"):
        RealtimeConnection(
            config,
            Start(
                threadId="conv_rt_b35w6_0001",
                outputModality="audio",
                version="v1",
                transport={"type": "existingCall", "callId": "rtc_owned"},
                includeStartupContext=False,
                prompt=None,
            ),
            "",
        )
    omitted = RealtimeConnection(
        config,
        Start(
            threadId="conv_rt_b35w6_0001",
            outputModality="audio",
            version="v1",
            transport={"type": "existingCall", "callId": "rtc_owned"},
            includeStartupContext=False,
        ),
        "",
    )
    assert omitted.call_id == "rtc_owned"


@pytest.mark.asyncio
async def test_thread_queue_update_and_start_error_codes_and_idle_guard(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    session = _DummySession()
    svc._sessions.add(session)  # type: ignore[arg-type]
    try:
        record = _create_thread(svc, title="QueueParity")
        svc._loaded_threads[record.id] = 60

        # Empty queue -> INVALID_REQUEST "queue is empty"
        with pytest.raises(JsonRpcError) as empty_exc:
            await svc.handle_thread_queue_start({"threadId": record.id}, session)  # type: ignore[arg-type]
        assert empty_exc.value.code == INVALID_REQUEST
        assert empty_exc.value.message == "queue is empty"

        # Update missing queued submission -> INVALID_REQUEST lowercase
        with pytest.raises(JsonRpcError) as upd_exc:
            await svc.handle_thread_queue_update(
                {
                    "threadId": record.id,
                    "queuedSubmissionId": "q_missing",
                    "input": [{"type": "text", "text": "updated"}],
                },
                session,  # type: ignore[arg-type]
            )
        assert upd_exc.value.code == INVALID_REQUEST
        assert upd_exc.value.message == "queued submission not found: q_missing"

        # Enqueue one item (queueOnly)
        added = await svc.handle_thread_queue_add(
            {
                "threadId": record.id,
                "clientUserMessageId": "msg_1",
                "input": [{"type": "text", "text": "queued follow-up"}],
            },
            session,  # type: ignore[arg-type]
        )
        qid = added["queuedSubmission"]["id"]

        # Start missing submission ID -> INVALID_REQUEST lowercase
        with pytest.raises(JsonRpcError) as missing_exc:
            await svc.handle_thread_queue_start(
                {"threadId": record.id, "queuedSubmissionId": "q_nope"},
                session,  # type: ignore[arg-type]
            )
        assert missing_exc.value.code == INVALID_REQUEST
        assert missing_exc.value.message == "queued submission not found: q_nope"

        # Active turn must NOT be steered; queued submission must remain intact.
        turn_start_calls: list[dict[str, Any]] = []

        async def _spy_turn_start(params: dict[str, Any], _sess: Any) -> dict[str, Any]:
            turn_start_calls.append(dict(params))
            return {"turn": {"id": "turn_started_1"}}

        monkeypatch.setattr(svc, "handle_turn_start", _spy_turn_start)

        active = ActiveTurn(
            thread_id=record.id,
            turn_id="turn_live",
            cancel_event=asyncio.Event(),
            accepting_steer=True,
            cwd=svc.default_workspace,
        )
        active.turn_input_queue.begin_turn("turn_live")
        svc._active_turns[(record.id, "turn_live")] = active
        try:
            with pytest.raises(JsonRpcError) as active_exc:
                await svc.handle_thread_queue_start(
                    {"threadId": record.id, "queuedSubmissionId": qid},
                    session,  # type: ignore[arg-type]
                )
            assert active_exc.value.code == INVALID_REQUEST
            assert active_exc.value.message == "thread already has an active or pending turn"
            assert turn_start_calls == []
            assert [item["id"] for item in svc._queued_messages.get(record.id, [])] == [qid]
        finally:
            svc._active_turns.pop((record.id, "turn_live"), None)

        # Pending query guard claim also rejects without popping.
        guards = conversation_query_guards()
        claim = guards.try_start(record.id, owner_id="test:pending")
        assert claim is not None
        try:
            with pytest.raises(JsonRpcError) as guard_exc:
                await svc.handle_thread_queue_start(
                    {"threadId": record.id, "queuedSubmissionId": qid},
                    session,  # type: ignore[arg-type]
                )
            assert guard_exc.value.code == INVALID_REQUEST
            assert guard_exc.value.message == "thread already has an active or pending turn"
            assert turn_start_calls == []
            assert [item["id"] for item in svc._queued_messages.get(record.id, [])] == [qid]
        finally:
            guards.end(claim)

        # Draining rejects without popping.
        svc._draining = True
        try:
            with pytest.raises(JsonRpcError) as drain_exc:
                await svc.handle_thread_queue_start(
                    {"threadId": record.id, "queuedSubmissionId": qid},
                    session,  # type: ignore[arg-type]
                )
            assert drain_exc.value.code != 0
            assert turn_start_calls == []
            assert [item["id"] for item in svc._queued_messages.get(record.id, [])] == [qid]
        finally:
            svc._draining = False

        # Once idle, queue start pops and starts turn cleanly.
        result = await svc.handle_thread_queue_start(
            {"threadId": record.id, "queuedSubmissionId": qid},
            session,  # type: ignore[arg-type]
        )
        assert result == {"turn": {"id": "turn_started_1"}}
        assert len(turn_start_calls) == 1
        assert svc._queued_messages.get(record.id, []) == []
    finally:
        await svc.shutdown()
