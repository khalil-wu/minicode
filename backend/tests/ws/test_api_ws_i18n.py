from __future__ import annotations

import json
import re
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import (
    _state,
    routes_agents,
    routes_chat,
    routes_git_settings,
    routes_github,
    routes_health,
    routes_llm,
    routes_voice,
)
from backend.api.i18n import (
    MESSAGES,
    bind_locale,
    get_current_locale,
    normalize_locale,
    resolve_websocket_locale,
    session_locale,
    t_api,
)
from backend.services.dictation_history import DictationHistory
from backend.services.github_service import GitHubCommandError
from backend.ws.agent_runner import _subagent_completion_progress
from backend.ws.handlers import mcp as ws_mcp
from backend.ws.handlers import user_message_queue as ws_queue
from backend.ws.handlers import session as ws_session

_HAN_RE = re.compile(r"[\u4e00-\u9fff]")
_PLACEHOLDER_RE = re.compile(r"\{(\w+)\}")


def test_backend_i18n_catalog_integrity_and_safe_formatting() -> None:
    assert MESSAGES, "Backend i18n catalog must not be empty"
    for code, (zh_text, en_text) in MESSAGES.items():
        assert zh_text.strip(), f"{code} is missing zh-CN copy"
        assert en_text.strip(), f"{code} is missing en-US copy"
        assert not _HAN_RE.search(en_text), f"{code} en-US copy leaks Chinese: {en_text!r}"
        assert set(_PLACEHOLDER_RE.findall(zh_text)) == set(_PLACEHOLDER_RE.findall(en_text)), (
            f"{code} placeholder mismatch between zh-CN and en-US"
        )

    assert t_api("chat.import_invalid_json", locale="zh-CN") == "会话文件不是有效 JSON："
    assert t_api("chat.import_invalid_json", locale="en-US", error=None) == "Conversation file is not valid JSON: "
    assert t_api("unknown.code", locale="en-US") == "unknown.code"


def test_locale_normalization_and_context_binding() -> None:
    assert normalize_locale("zh-CN") == "zh-CN"
    assert normalize_locale("zh_Hans") == "zh-CN"
    assert normalize_locale("en-US") == "en-US"
    assert normalize_locale("en_GB") == "en-US"
    assert normalize_locale("en-US,en;q=0.9,zh-CN;q=0.8") == "en-US"
    assert normalize_locale("fr-FR;q=0.9,zh-CN;q=0.8,en-US;q=0.7") == "zh-CN"
    assert normalize_locale("fr-FR;q=0.9,en-GB;q=0.8,zh-CN;q=0.5") == "en-US"
    assert normalize_locale("", default="zh-CN") == "zh-CN"
    assert normalize_locale(None, default="zh-CN") == "zh-CN"

    assert get_current_locale() == "zh-CN"
    with bind_locale("en-US"):
        assert get_current_locale() == "en-US"
        with bind_locale("zh-CN"):
            assert get_current_locale() == "zh-CN"
        assert get_current_locale() == "en-US"
    assert get_current_locale() == "zh-CN"

    # Mock / missing ui_locale falls back cleanly without crashing.
    assert session_locale(None) == "zh-CN"
    assert session_locale(MagicMock()) == "zh-CN"
    assert session_locale(SimpleNamespace(ui_locale="en-US")) == "en-US"
    assert resolve_websocket_locale(SimpleNamespace(headers={"x-minicode-locale": "en-US"}, query_params={})) == "en-US"
    assert resolve_websocket_locale(SimpleNamespace(headers={}, query_params={"locale": "en-US"})) == "en-US"
    assert resolve_websocket_locale(MagicMock()) == "zh-CN"


def test_voice_routes_switch_between_default_zh_and_en(monkeypatch, tmp_path) -> None:
    payload = {
        "provider": "custom",
        "custom": {
            "display_name": "",
            "wire_api": "chat",
            "base_url": "https://speech.example/v1",
            "has_api_key": True,
            "headers": {"Authorization": "token"},
        },
        "openai": {
            "display_name": "OpenAI",
            "wire_api": "responses",
            "base_url": "https://api.openai.com/v1",
            "has_api_key": False,
            "headers": {},
        },
        "anthropic": {
            "display_name": "Anthropic",
            "base_url": "https://api.anthropic.com",
            "has_api_key": True,
            "headers": {},
        },
    }
    routes_voice._checks.clear()
    routes_voice._transcribing_recordings.clear()
    monkeypatch.setattr(routes_voice, "dictation_history", DictationHistory(tmp_path / "dictation"))
    monkeypatch.setattr(routes_voice, "get_llm_settings_payload", lambda *_args, **_kwargs: payload)

    app = FastAPI()
    app.include_router(routes_voice.router)
    client = TestClient(app)

    zh_res = client.get("/api/voice/status", params={"provider": "custom", "model": "asr-1"})
    assert zh_res.status_code == 200
    assert zh_res.json()["label"] == "自定义服务"
    assert zh_res.json()["reason"] == "配置已就绪，尚未确认远端转录接口是否可用。"
    assert zh_res.json()["reason_code"] == "voice.ready_unverified"

    en_res = client.get(
        "/api/voice/status",
        params={"provider": "custom", "model": "asr-1"},
        headers={"X-MiniCode-Locale": "en-US"},
    )
    assert en_res.status_code == 200
    assert en_res.json()["label"] == "Custom provider"
    assert en_res.json()["reason"] == "Configuration is ready; remote transcription endpoint availability has not been confirmed yet."
    assert en_res.json()["reason_code"] == "voice.ready_unverified"

    en_anthropic = client.get(
        "/api/voice/status",
        params={"provider": "anthropic", "model": "asr-1"},
        headers={"Accept-Language": "en-US,en;q=0.9"},
    )
    assert en_anthropic.status_code == 200
    assert "Messages API" in en_anthropic.json()["reason"]

    zh_missing = client.delete("/api/voice/recordings/missing-id")
    en_missing = client.delete("/api/voice/recordings/missing-id", headers={"X-MiniCode-Locale": "en-US"})
    assert zh_missing.status_code == 404 and zh_missing.json()["detail"] == "录音已被删除。"
    assert en_missing.status_code == 404 and en_missing.json()["detail"] == "This recording has already been deleted."


def test_github_and_agents_and_git_and_chat_and_sandbox_routes_honor_locale(monkeypatch, tmp_path) -> None:
    app = FastAPI()
    app.include_router(routes_github.router)
    app.include_router(routes_agents.router)
    app.include_router(routes_git_settings.router)
    app.include_router(routes_chat.router)
    app.include_router(routes_llm.router)
    app.include_router(routes_health.router)
    client = TestClient(app)

    # 1. GitHub status error + streaming login error (verifies StreamingResponse captures locale)
    async def fail_status():
        raise GitHubCommandError("gh failed")

    async def fail_login_events(_command):
        raise GitHubCommandError("auth failed")
        yield  # pragma: no cover

    monkeypatch.setattr(routes_github, "github_connection_status", fail_status)
    monkeypatch.setattr(routes_github, "github_cli_command", lambda: ["gh"])
    monkeypatch.setattr(routes_github, "github_login_events", fail_login_events)

    assert client.get("/api/github/status").json()["detail"] == "暂时无法读取 GitHub 连接状态，请重试。"
    assert client.get("/api/github/status", headers={"X-MiniCode-Locale": "en-US"}).json()["detail"] == (
        "Could not read GitHub connection status right now. Please try again."
    )

    zh_stream = client.post("/api/github/login")
    en_stream = client.post("/api/github/login", headers={"X-MiniCode-Locale": "en-US"})
    assert json.loads(zh_stream.text.strip())["message"] == "GitHub 连接未完成，请重试。"
    assert json.loads(en_stream.text.strip())["message"] == "GitHub connection did not finish. Please try again."

    # 2. Agents editor disabled
    monkeypatch.setattr("backend.feature_flags.feature_enabled", lambda _flag: False)
    assert client.get("/api/agents").json()["detail"] == "智能体编辑器功能已禁用。"
    assert client.get("/api/agents", headers={"X-MiniCode-Locale": "en-US"}).json()["detail"] == "Agent editor is disabled."

    # 3. Git settings OSError
    def raise_os_error(_req):
        raise OSError("disk full")

    monkeypatch.setattr(routes_git_settings, "update_git_preferences", raise_os_error)
    assert client.put("/api/settings/git", json={}).json()["detail"] == "无法保存 Git 偏好：disk full"
    assert client.put("/api/settings/git", json={}, headers={"X-MiniCode-Locale": "en-US"}).json()["detail"] == (
        "Could not save Git preferences: disk full"
    )

    # 4. Chat conversation import invalid JSON
    fake_session = SimpleNamespace(conversation_repo=None, attachment_store=None, artifact_store=None)
    monkeypatch.setattr(_state, "ws_manager", SimpleNamespace(get_session=lambda _sid: fake_session))
    zh_import = client.post(
        "/api/conversations/import?session_id=s1",
        files={"file": ("conv.json", b"{invalid", "application/json")},
    )
    en_import = client.post(
        "/api/conversations/import?session_id=s1",
        files={"file": ("conv.json", b"{invalid", "application/json")},
        headers={"X-MiniCode-Locale": "en-US"},
    )
    assert zh_import.status_code == 422 and zh_import.json()["detail"].startswith("会话文件不是有效 JSON：")
    assert en_import.status_code == 422 and en_import.json()["detail"].startswith("Conversation file is not valid JSON: ")

    # 5. Sandbox status via asyncio.to_thread propagates ContextVar locale
    monkeypatch.setattr(
        "backend.permissions.profiles.sandbox_capability_for_context",
        lambda *_args, **_kwargs: {
            "backend_available": True,
            "filesystem_isolated": True,
            "backend": "seatbelt",
            "reason": "",
        },
    )
    zh_sandbox = client.get("/api/sandbox/status")
    en_sandbox = client.get("/api/sandbox/status", headers={"X-MiniCode-Locale": "en-US"})
    assert zh_sandbox.status_code == 200 and zh_sandbox.json()["description"] == "受限命令执行环境已就绪。"
    assert en_sandbox.status_code == 200 and en_sandbox.json()["description"] == (
        "Restricted command execution environment is ready."
    )


@pytest.mark.asyncio
async def test_ws_handlers_honor_session_locale() -> None:
    # 1. Official agent steer rejection
    events_zh: list = []
    events_en: list = []

    def make_steer_session(ui_locale: str | None, sink: list):
        session = SimpleNamespace(
            run_manager=SimpleNamespace(
                steer_target_rejection=lambda *_args, **_kwargs: {
                    "reason": "active_turn_not_steerable",
                    "turn_kind": "official_agent",
                    "conversation_id": "conv-1",
                }
            ),
            emit_command_result=AsyncMock(side_effect=lambda *args, **kwargs: sink.append((args, kwargs))),
            send_event=AsyncMock(side_effect=lambda ev: sink.append(ev)),
        )
        if ui_locale is not None:
            session.ui_locale = ui_locale
        return session

    await ws_queue.handle_user_message_queue_steer(
        make_steer_session(None, events_zh),
        {"conversation_id": "conv-1", "message_id": "m1"},
    )
    await ws_queue.handle_user_message_queue_steer(
        make_steer_session("en-US", events_en),
        {"conversation_id": "conv-1", "message_id": "m1"},
    )
    assert events_zh[0].data["message"] == "当前官方智能体会话不支持中途引导，消息已保留在排队队列中。"
    assert events_en[0].data["message"] == (
        "This official agent session does not support mid-turn steering; your message remains in the queue."
    )

    # 2. Provider runtime unavailable
    with pytest.raises(ValueError, match="当前会话没有可用的 provider runtime"):
        ws_mcp._provider_runtime(SimpleNamespace(active_conversation_id="c1"))
    with pytest.raises(ValueError, match="No provider runtime is available for the current session."):
        ws_mcp._provider_runtime(SimpleNamespace(active_conversation_id="c1", ui_locale="en-US"))

    # 3. Subagent completion progress labels
    for status, zh_expected, en_expected in [
        ("completed", "Worker已完成", "Worker completed"),
        ("partial", "Worker部分完成", "Worker partially completed"),
        ("failed", "Worker失败", "Worker failed"),
        ("cancelled", "Worker已停止", "Worker stopped"),
    ]:
        payload = {"subagent_id": "s1", "teammate_name": "Worker", "status": status}
        assert _subagent_completion_progress(payload).data["message"] == zh_expected
        assert _subagent_completion_progress(payload, locale="en-US").data["message"] == en_expected

    # 4. session.sync updates session.ui_locale when data carries locale
    recorded: list[str] = []
    dummy = SimpleNamespace(
        set_ui_locale=lambda value: recorded.append(value),
        ws_manager=None,
        active_conversation_id=None,
        session_id="sess-locale",
        conversation_repo=SimpleNamespace(get_conversation_view=lambda _cid: None),
        event_outbox=SimpleNamespace(current_replay_seq=0, replay_log_degraded=False, replay_window_after=lambda _s: ([], False)),
        runtime_snapshot=lambda: {"capabilities": {"provider_capabilities": {}}},
        session_lifecycle=SimpleNamespace(current_workspace_root=lambda: None),
        selected_model="",
        provider="",
        available_models=[],
        models_source="default",
        send_payload=AsyncMock(),
        reemit_pending_state=AsyncMock(),
        schedule_next_queued_user_message=lambda _cid: None,
    )
    # Monkeypatching SessionRestoreManager locally via simple subclass
    from backend.ws import session_restore

    original_sync = session_restore.SessionRestoreManager.sync_session

    async def fake_sync(self, *, session_id, session_snapshot):
        return {"session_id": session_id, "synced": True, "session": session_snapshot}

    session_restore.SessionRestoreManager.sync_session = fake_sync
    try:
        await ws_session.handle_session_sync(dummy, {"locale": "en-US"})
    finally:
        session_restore.SessionRestoreManager.sync_session = original_sync
    assert recorded == ["en-US"]
