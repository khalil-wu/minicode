from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.app_server.protocol import DEFAULT_MAX_FRAME_BYTES, INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.feature_flags import (
    DEFAULT_FEATURE_FLAGS,
    FEATURE_SPECS,
    experimental_feature_list_entries,
    load_feature_flags,
)
from backend.ws.command_dispatcher import SessionCommandDispatcher


class _FakeSession:
    def __init__(self) -> None:
        self.configured: dict | None = None
        self.notifications: list[tuple[str, dict]] = []

    def configure_initialize_state(self, **kwargs) -> None:
        self.configured = dict(kwargs)

    async def notify(self, method: str, params: dict) -> None:
        self.notifications.append((method, dict(params)))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "params,expected_code,expected_substring",
    [
        ({}, INVALID_PARAMS, "clientInfo is required"),
        ({"clientInfo": None}, INVALID_PARAMS, "clientInfo is required"),
        ({"clientInfo": "desktop"}, INVALID_PARAMS, "clientInfo must be an object"),
        ({"clientInfo": {"version": "1.0"}}, INVALID_PARAMS, "clientInfo.name is required"),
        ({"clientInfo": {"name": None, "version": "1.0"}}, INVALID_PARAMS, "clientInfo.name is required"),
        ({"clientInfo": {"name": "", "version": "1.0"}}, INVALID_REQUEST, "Invalid clientInfo.name"),
        ({"clientInfo": {"name": "bad\nname", "version": "1.0"}}, INVALID_REQUEST, "Invalid clientInfo.name"),
        ({"clientInfo": {"name": "Codex Desktop"}}, INVALID_PARAMS, "clientInfo.version is required"),
        ({"clientInfo": {"name": "Codex Desktop", "version": None}}, INVALID_PARAMS, "clientInfo.version is required"),
        ({"clientInfo": {"name": "Codex Desktop", "version": 123}}, INVALID_PARAMS, "clientInfo.version must be a string"),
    ],
)
async def test_initialize_rejects_missing_or_invalid_client_info(
    tmp_path: Path,
    params: dict,
    expected_code: int,
    expected_substring: str,
) -> None:
    service = AppServerService(repository=ConversationRepository(tmp_path / "store"), default_workspace=tmp_path)
    session = _FakeSession()
    with pytest.raises(JsonRpcError) as exc_info:
        await service.handle_initialize(params, session)  # type: ignore[arg-type]
    assert exc_info.value.code == expected_code
    assert expected_substring in exc_info.value.message
    assert session.configured is None


@pytest.mark.asyncio
async def test_initialize_accepts_valid_client_info(tmp_path: Path) -> None:
    service = AppServerService(repository=ConversationRepository(tmp_path / "store"), default_workspace=tmp_path)
    session = _FakeSession()
    result = await service.handle_initialize(
        {"clientInfo": {"name": "Codex Desktop", "version": "26.1218.51550", "title": "Codex"}},
        session,  # type: ignore[arg-type]
    )
    assert "Codex Desktop; 26.1218.51550" in result["userAgent"]
    assert session.configured is not None
    assert session.configured["client_info"] == {
        "name": "Codex Desktop",
        "version": "26.1218.51550",
        "title": "Codex",
    }


@pytest.mark.asyncio
async def test_thread_fork_validates_and_persists_permissions(tmp_path: Path) -> None:
    service = AppServerService(repository=ConversationRepository(tmp_path / "store"), default_workspace=tmp_path)
    session = _FakeSession()
    await service.handle_initialize(
        {"clientInfo": {"name": "test", "version": "1.0"}},
        session,  # type: ignore[arg-type]
    )
    started = await service.handle_thread_start({"cwd": str(tmp_path)}, session)  # type: ignore[arg-type]
    tid = started["thread"]["id"]

    with pytest.raises(JsonRpcError) as exc_sandbox:
        await service.handle_thread_fork(
            {"threadId": tid, "permissions": {"id": "custom"}, "sandbox": "workspace-write"},
            session,  # type: ignore[arg-type]
        )
    assert exc_sandbox.value.code == INVALID_REQUEST
    assert "cannot both be set" in exc_sandbox.value.message

    with pytest.raises(JsonRpcError) as exc_policy:
        await service.handle_thread_fork(
            {
                "threadId": tid,
                "permissions": {"id": "custom"},
                "sandboxPolicy": {"type": "workspaceWrite"},
            },
            session,  # type: ignore[arg-type]
        )
    assert exc_policy.value.code == INVALID_REQUEST
    assert "cannot both be set" in exc_policy.value.message

    with pytest.raises(JsonRpcError) as exc_type:
        await service.handle_thread_fork(
            {"threadId": tid, "permissions": "invalid"},
            session,  # type: ignore[arg-type]
        )
    assert exc_type.value.code == INVALID_PARAMS
    assert "permissions must be an object" in exc_type.value.message

    profile = {"id": "workspace-custom", "label": "Custom"}
    forked = await service.handle_thread_fork(
        {"threadId": tid, "permissions": profile},
        session,  # type: ignore[arg-type]
    )
    forked_record = service.repository.get_conversation(forked["thread"]["id"])
    assert forked_record is not None
    stored_settings = (forked_record.context_snapshot or {}).get("app_server_settings") or {}
    assert stored_settings.get("active_permission_profile") == profile


@pytest.mark.asyncio
async def test_realtime_start_reloads_provider_credentials_and_fails_closed(tmp_path: Path, monkeypatch) -> None:
    import backend.app_server.service as service_mod
    from backend.config import LLMSettings

    default_llm = LLMSettings(
        provider="openai",
        model="gpt-5",
        base_url="https://default-openai.example/v1",
        api_key="sk-default-leak",
        default_headers=(("X-Default", "1"),),
        auth_header="authorization",
        proxy_mode="direct",
        aws=None,
        wire_api="responses",
    )
    fake_config = SimpleNamespace(
        llm=default_llm,
        config_layer_stack=None,
        feature_flags=SimpleNamespace(enabled=lambda _name, default=True: True),
        application_network_policy=None,
        audio=None,
    )
    monkeypatch.setattr(service_mod, "load_config", lambda **_kwargs: fake_config)

    class _FakeRuntime:
        def __init__(self, *, configured: bool, spec=None) -> None:
            self._configured = configured
            self._spec = spec
            self.resolved_calls: list[tuple[str, str]] = []

        def get_provider(self, provider: str):
            if provider == "custom_alt":
                return SimpleNamespace(configured=self._configured)
            return None

        def get_model(self, provider: str, model: str):
            if provider == "custom_alt" and self._spec is not None:
                return SimpleNamespace(id=model)
            return None

        def resolve_adapter_spec(self, provider: str, model: str):
            self.resolved_calls.append((provider, model))
            return self._spec

    alt_spec = SimpleNamespace(
        api="openai-responses",
        base_url="https://alt-provider.example/v1",
        api_key="sk-alt-secret",
        headers={"X-Alt": "yes"},
        auth_header="authorization",
        proxy_mode="system",
        aws=None,
    )
    alt_runtime = _FakeRuntime(configured=True, spec=alt_spec)

    repo = ConversationRepository(tmp_path / "store")
    session = _FakeSession()
    created = repo.create_conversation(workspace_root=str(tmp_path))
    tid = created.id
    repo.update_model_selection(tid, provider="custom_alt", model="alt-voice-1")

    service = AppServerService(repository=repo, default_workspace=tmp_path, model_runtime=alt_runtime)
    record = repo.get_conversation(tid)
    assert record is not None
    rt_config = service._build_realtime_config_for_thread(record)
    assert alt_runtime.resolved_calls == [("custom_alt", "alt-voice-1")]
    assert rt_config.configured is True
    assert rt_config.base_url == "https://alt-provider.example/v1"
    assert rt_config.headers["Authorization"] == "Bearer sk-alt-secret"
    assert rt_config.headers["X-Alt"] == "yes"
    assert "X-Default" not in rt_config.headers
    assert rt_config.proxy_mode == "system"

    # Unavailable alternate provider must fail closed and NOT leak default provider credentials.
    missing_runtime = _FakeRuntime(configured=False, spec=None)
    missing_service = AppServerService(repository=repo, default_workspace=tmp_path, model_runtime=missing_runtime)
    repo.update_model_selection(tid, provider="custom_alt", model="missing-model")
    with pytest.raises(JsonRpcError) as exc_info:
        await missing_service.handle_thread_realtime_start(
            {"threadId": tid, "outputModality": "audio"},
            session,  # type: ignore[arg-type]
        )
    assert exc_info.value.code == INVALID_REQUEST
    assert "unavailable" in exc_info.value.message.lower()

    # Without an injected model_runtime, switching to an unresolvable provider still fails closed.
    no_runtime_service = AppServerService(repository=repo, default_workspace=tmp_path, model_runtime=None)
    with pytest.raises(JsonRpcError) as exc_no_rt:
        await no_runtime_service.handle_thread_realtime_start(
            {"threadId": tid, "outputModality": "audio"},
            session,  # type: ignore[arg-type]
        )
    assert exc_no_rt.value.code == INVALID_REQUEST
    assert "unavailable" in exc_no_rt.value.message.lower()


@pytest.mark.asyncio
async def test_ws_command_dispatcher_rejects_oversized_frame_and_raw_nul(tmp_path: Path) -> None:
    events: list = []
    scheduled: list = []
    # Multibyte frame whose char count is < limit while UTF-8 byte length exceeds DEFAULT_MAX_FRAME_BYTES.
    utf8_char = "\u4e2d"  # 3 UTF-8 bytes
    oversized_utf8 = utf8_char * (DEFAULT_MAX_FRAME_BYTES // 3 + 1)
    assert len(oversized_utf8) < DEFAULT_MAX_FRAME_BYTES
    assert len(oversized_utf8.encode("utf-8")) > DEFAULT_MAX_FRAME_BYTES

    frames = [
        "x" * (DEFAULT_MAX_FRAME_BYTES + 1),
        oversized_utf8,
        '{"type":"scheduler.heartbeat.renderer_state\x00","state":"idle"}',
        json.dumps({"type": "thread/realtime/status", "conversation_id": "conv_1"}),
    ]
    index = 0

    class _FakeWs:
        async def receive_text(self) -> str:
            nonlocal index
            if index >= len(frames):
                ws_session.is_connected = False
                return "{}"
            frame = frames[index]
            index += 1
            return frame

    async def _send_event(event) -> None:
        events.append(event)

    ws_session = SimpleNamespace(
        session_id="ws_test_1",
        is_connected=True,
        connection_generation=1,
        ws=_FakeWs(),
        send_event=_send_event,
        ws_manager=SimpleNamespace(),
    )
    dispatcher = SessionCommandDispatcher(ws_session, root_dir=tmp_path)  # type: ignore[arg-type]
    dispatcher._schedule_transient_client_command = lambda cmd, gen: scheduled.append((cmd.type, gen))  # type: ignore[method-assign]

    await dispatcher.run(1)

    assert len(events) == 3
    assert "exceeds maximum frame size" in events[0].data["message"]
    assert "exceeds maximum frame size" in events[1].data["message"]
    assert events[2].data["message"] == "Invalid JSON message"
    assert scheduled == [("thread/realtime/status", 1)]


def test_upstream_stable_feature_flags_and_code_mode_dependency() -> None:
    expected_stable = (
        "write_stdin_approval",
        "cli_daybreak",
        "api_key_cyber_access_programs",
        "unbounded_connection_retries",
        "computer_use",
        "remote_plugin",
        "plugin_sharing",
    )
    entries = {entry["name"]: entry for entry in experimental_feature_list_entries({})}
    for key in expected_stable:
        assert key in FEATURE_SPECS
        assert FEATURE_SPECS[key].stage == "stable"
        assert DEFAULT_FEATURE_FLAGS[key] is True
        assert entries[key]["stage"] == "stable"
        assert entries[key]["defaultEnabled"] is True

    overridden = load_feature_flags({"features": {"computer_use": False, "code_mode_only": True}})
    assert overridden.enabled("computer_use") is False
    assert overridden.enabled("code_mode_only") is True
    assert overridden.enabled("code_mode") is True
