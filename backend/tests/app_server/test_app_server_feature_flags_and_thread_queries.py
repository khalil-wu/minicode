"""Batch 9 parity tests for codex-rs AppServer RPC contracts."""
from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    return AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=ws)


# ---------------------------------------------------------------------------
# 1. experimentalFeature/list threadId validation
#    (codex-rs app-server/src/request_processors/catalog_processor.rs:386-393)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_experimental_feature_list_thread_id_validation(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()

    for bad_type in (123, True, ["conv_abcdef"]):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_experimental_feature_list({"threadId": bad_type}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_PARAMS

    for blank in ("", "   "):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_experimental_feature_list({"threadId": blank}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == "invalid thread id: threadId must not be empty"

    with pytest.raises(JsonRpcError) as bad_fmt:
        await svc.handle_experimental_feature_list({"threadId": "../escape"}, session)  # type: ignore[arg-type]
    assert bad_fmt.value.code == INVALID_REQUEST
    assert bad_fmt.value.message.startswith("invalid thread id: ")

    missing_uuid = "11111111-2222-3333-4444-555555555555"
    with pytest.raises(JsonRpcError) as uuid_exc:
        await svc.handle_experimental_feature_list({"threadId": missing_uuid}, session)  # type: ignore[arg-type]
    assert uuid_exc.value.code == INVALID_REQUEST
    assert uuid_exc.value.message == f"thread not found: {missing_uuid}"

    record = svc.repository.create_conversation(
        title="Feature List Thread",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
    )
    res = await svc.handle_experimental_feature_list({"threadId": record.id, "limit": 2}, session)  # type: ignore[arg-type]
    assert len(res["data"]) == 2


# ---------------------------------------------------------------------------
# 2. experimentalFeature/enablement/set unknown-key ignore & validation
#    (codex-rs app-server/src/request_processors/config_processor.rs:317-338)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_experimental_feature_enablement_set_ignores_unknown_keys(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import backend.config as backend_config
    import backend.config_helpers as backend_config_helpers

    settings_file = tmp_path / "settings.json"
    settings_file.write_text("{}", encoding="utf-8")
    monkeypatch.setattr(backend_config, "SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr(backend_config_helpers, "SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.delenv("MINICODE_FEATURE_ASYNC_COMPACTION", raising=False)

    svc = _make_service(tmp_path)
    session = _DummySession()

    with pytest.raises(JsonRpcError) as bad_params:
        await svc.handle_experimental_feature_enablement_set("bad", session)  # type: ignore[arg-type]
    assert bad_params.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as bad_value:
        await svc.handle_experimental_feature_enablement_set(
            {"enablement": {"async_compaction": "yes"}}, session  # type: ignore[arg-type]
        )
    assert bad_value.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as mixed_bad_value:
        await svc.handle_experimental_feature_enablement_set(
            {"enablement": {"nonexistent_flag": "nope"}}, session  # type: ignore[arg-type]
        )
    assert mixed_bad_value.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as bad_key:
        await svc.handle_experimental_feature_enablement_set(
            {"enablement": {123: True}}, session  # type: ignore[arg-type]
        )
    assert bad_key.value.code == INVALID_PARAMS

    with caplog.at_level(logging.WARNING):
        empty_res = await svc.handle_experimental_feature_enablement_set(
            {"enablement": {"": True, "nonexistent_flag": True}}, session  # type: ignore[arg-type]
        )
    assert empty_res == {"enablement": {}}
    assert "ignoring invalid experimental feature enablement keys" in caplog.text
    assert "nonexistent_flag" in caplog.text

    caplog.clear()
    with caplog.at_level(logging.WARNING):
        mixed_res = await svc.handle_experimental_feature_enablement_set(
            {"enablement": {"unknown_beta_x": False, "async_compaction": True}}, session  # type: ignore[arg-type]
        )
    assert mixed_res == {"enablement": {"async_compaction": True}}
    assert "unknown_beta_x" in caplog.text


# ---------------------------------------------------------------------------
# 3. configRequirements/read payload contract
#    (codex-rs app-server/src/request_processors/config_processor.rs:141-157,
#     app-server-protocol/src/protocol/v2/config.rs:840-848)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_config_requirements_read_omits_unimplemented_speed_mode_flag(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from backend.managed_settings import ManagedSettingsResult

    requirements_file = tmp_path / "requirements.toml"
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(requirements_file))
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "absent.toml"))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "managed"))
    monkeypatch.setattr("backend.managed_settings._load_admin_platform_settings", lambda: ManagedSettingsResult({}))
    monkeypatch.setattr("backend.workspace.state.get_explicit_active_workspace_root", lambda: None)

    svc = _make_service(tmp_path)
    session = _DummySession()
    result = await svc.handle_config_requirements_read({}, session)  # type: ignore[arg-type]
    # MiniCode does not enforce independent fast/ultrafast requirements yet, so
    # supportsIndependentSpeedModes must remain omitted per protocol/v2/config.rs:841-843.
    assert result == {"requirements": None}


# ---------------------------------------------------------------------------
# 4. thread/loaded/list cursor & limit parity
#    (codex-rs app-server/src/request_processors/thread_processor.rs:3064-3113)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_loaded_list_cursor_and_limit_parity(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()

    # Empty set ignores invalid cursor string, still rejects non-string cursor type.
    assert await svc.handle_thread_loaded_list({"cursor": "not-a-uuid"}, session) == {  # type: ignore[arg-type]
        "data": [],
        "nextCursor": None,
    }
    with pytest.raises(JsonRpcError) as non_str:
        await svc.handle_thread_loaded_list({"cursor": 123}, session)  # type: ignore[arg-type]
    assert non_str.value.code == INVALID_REQUEST

    id_a = "00000000-0000-0000-0000-00000000000a"
    id_b = "00000000-0000-0000-0000-00000000000b"
    svc._loaded_threads.update({id_b: 0, id_a: 0})

    with pytest.raises(JsonRpcError) as bad_cursor:
        await svc.handle_thread_loaded_list({"cursor": "not-a-uuid"}, session)  # type: ignore[arg-type]
    assert bad_cursor.value.code == INVALID_REQUEST
    assert bad_cursor.value.message == "invalid cursor: not-a-uuid"

    # limit=0 clamps to 1.
    page1 = await svc.handle_thread_loaded_list({"limit": 0}, session)  # type: ignore[arg-type]
    assert page1 == {"data": [id_a], "nextCursor": id_a}

    # Uppercase UUID cursor is normalized and advances strictly past id_a.
    page2 = await svc.handle_thread_loaded_list({"cursor": id_a.upper(), "limit": 1}, session)  # type: ignore[arg-type]
    assert page2 == {"data": [id_b], "nextCursor": None}


# ---------------------------------------------------------------------------
# 5. thread/read threadId & includeTurns validation
#    (codex-rs app-server/src/request_processors/thread_processor.rs:3115-3138)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_read_validation_before_recovery(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()
    recovered: list[str] = []

    async def _track_recover(tid: str) -> None:
        recovered.append(tid)

    monkeypatch.setattr(svc, "_recover_thread_journal", _track_recover)

    for missing_or_bad_type in (None, 123, True, ["conv_abcdef"]):
        params: dict[str, Any] = {} if missing_or_bad_type is None else {"threadId": missing_or_bad_type}
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_thread_read(params, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_PARAMS

    for blank in ("", "   "):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_thread_read({"threadId": blank, "includeTurns": True}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == "invalid thread id: threadId must not be empty"

    with pytest.raises(JsonRpcError) as bad_fmt:
        await svc.handle_thread_read({"threadId": "../escape", "includeTurns": True}, session)  # type: ignore[arg-type]
    assert bad_fmt.value.code == INVALID_REQUEST
    assert bad_fmt.value.message == "invalid thread id: ../escape"

    missing_uuid = "11111111-2222-3333-4444-555555555555"
    with pytest.raises(JsonRpcError) as uuid_exc:
        await svc.handle_thread_read({"threadId": missing_uuid, "includeTurns": True}, session)  # type: ignore[arg-type]
    assert uuid_exc.value.code == INVALID_REQUEST
    assert uuid_exc.value.message == f"thread not loaded: {missing_uuid}"

    record = svc.repository.create_conversation(
        title="Read Target",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
    )
    for bad_bool in ("false", 1, []):
        with pytest.raises(JsonRpcError) as bool_exc:
            await svc.handle_thread_read({"threadId": record.id, "includeTurns": bad_bool}, session)  # type: ignore[arg-type]
        assert bool_exc.value.code == INVALID_PARAMS

    assert recovered == []

    res = await svc.handle_thread_read({"threadId": record.id, "includeTurns": True}, session)  # type: ignore[arg-type]
    assert res["thread"]["id"] == record.id
    assert recovered == [record.id]


# ---------------------------------------------------------------------------
# 6. thread/list excludedThreadIds format validation
#    (codex-rs app-server/src/request_processors/thread_processor.rs:2784-2790)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_list_excluded_thread_ids_format_validation(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()
    record = svc.repository.create_conversation(
        title="List Target",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
    )

    with pytest.raises(JsonRpcError) as bad_excl:
        await svc.handle_thread_list({"excludedThreadIds": ["not-a-thread-id"]}, session)  # type: ignore[arg-type]
    assert bad_excl.value.code == INVALID_PARAMS
    assert bad_excl.value.message == "invalid excluded thread id: not-a-thread-id"

    res = await svc.handle_thread_list(
        {"excludedThreadIds": [record.id, "11111111-2222-3333-4444-555555555555"]},
        session,  # type: ignore[arg-type]
    )
    assert res["data"] == []
