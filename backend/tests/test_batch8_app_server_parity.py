"""Batch 8 parity tests for codex-rs model/list, mcpServerStatus/list, and review/start contracts."""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService, _resolve_model_list_params
from backend.conversations.repository import ConversationRepository


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


def _make_service(tmp_path: Path, mcp_manager: Any = None) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    svc = AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=ws)
    svc.mcp_manager = mcp_manager
    return svc


def _configure_model_catalog(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    models: list[str],
    model_overrides: dict[str, dict[str, Any]] | None = None,
) -> tuple[Path, AppServerService]:
    import backend.config as config
    import backend.config_helpers as config_helpers
    import backend.llm.model_runtime as model_runtime_mod

    state_dir = tmp_path / "state"
    home_dir = tmp_path / "home"
    ws = tmp_path / "ws"
    state_dir.mkdir(exist_ok=True)
    home_dir.mkdir(exist_ok=True)
    ws.mkdir(exist_ok=True)
    (ws / ".git").mkdir(exist_ok=True)

    settings_file = state_dir / "settings.json"
    models_file = state_dir / "models.json"
    settings_file.write_text(
        json.dumps(
            {
                "features": {"plugins": False, "hooks": False, "memories": False},
                "llm": {
                    "provider": "custom",
                    "custom": {
                        "base_url": "http://127.0.0.1:9/v1",
                        "model": models[0] if models else "empty-default",
                        "available_models": models,
                        "wire_api": "chat",
                        "proxy_mode": "direct",
                    },
                },
            }
        ),
        encoding="utf-8",
    )
    models_file.write_text(
        json.dumps({"providers": {"custom": {"model_overrides": model_overrides or {}}}}),
        encoding="utf-8",
    )

    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state_dir))
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(state_dir))
    monkeypatch.setenv("HOME", str(home_dir))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "absent-requirements.toml"))
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "absent-system.toml"))
    monkeypatch.setattr(config, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr(model_runtime_mod, "_DEFAULT_MODELS_CONFIG_FILE", models_file)

    svc = AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=ws)
    return ws, svc


# ---------------------------------------------------------------------------
# 1. model/list (codex-rs catalog_processor.rs:325-348)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_model_list_cursor_errors_and_limit_zero_clamp(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws, svc = _configure_model_catalog(
        tmp_path,
        monkeypatch,
        models=["m-1", "m-2"],
    )
    session = _DummySession()

    full = await svc.handle_model_list({"cwd": str(ws)}, session)  # type: ignore[arg-type]
    assert [item["id"] for item in full["data"]] == ["m-1", "m-2"]
    assert full["nextCursor"] is None

    for bad_cursor in ("²", " 0", "0 ", "", "-1", "abc", "1.5"):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_model_list({"cwd": str(ws), "cursor": bad_cursor}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == f"invalid cursor: {bad_cursor}"

    for non_str in (0, True, ["0"]):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_model_list({"cwd": str(ws), "cursor": non_str}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as oob_exc:
        await svc.handle_model_list({"cwd": str(ws), "cursor": "99"}, session)  # type: ignore[arg-type]
    assert oob_exc.value.code == INVALID_REQUEST
    assert oob_exc.value.message == "cursor 99 exceeds total models 2"

    # limit=0 is clamped to 1 per catalog_processor.rs:335.
    clamped = await svc.handle_model_list({"cwd": str(ws), "limit": 0}, session)  # type: ignore[arg-type]
    assert [item["id"] for item in clamped["data"]] == ["m-1"]
    assert clamped["nextCursor"] == "1"

    for bad_limit in (-1, True, False, "1"):
        with pytest.raises(JsonRpcError) as lim_exc:
            await svc.handle_model_list({"cwd": str(ws), "limit": bad_limit}, session)  # type: ignore[arg-type]
        assert lim_exc.value.code == INVALID_PARAMS

    # Direct helper check matches handler contract.
    with pytest.raises(JsonRpcError) as helper_exc:
        _resolve_model_list_params({"cursor": " 1"})
    assert helper_exc.value.code == INVALID_REQUEST
    assert helper_exc.value.message == "invalid cursor:  1"
    assert _resolve_model_list_params({"limit": 0})[4] == 1


@pytest.mark.asyncio
async def test_model_list_empty_catalog_returns_empty_before_cursor_validation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws, svc = _configure_model_catalog(
        tmp_path,
        monkeypatch,
        models=[],
    )
    session = _DummySession()

    # codex-rs catalog_processor.rs:328-333 returns empty before cursor parsing/bounds checks.
    for cursor in ("99", "invalid", "²", " 0"):
        res = await svc.handle_model_list(
            {"cwd": str(ws), "modelProvider": "custom", "cursor": cursor},
            session,  # type: ignore[arg-type]
        )
        assert res == {"data": [], "nextCursor": None}


# ---------------------------------------------------------------------------
# 2. mcpServerStatus/list (codex-rs mcp_processor.rs:550-564)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_mcp_status_list_strict_ascii_cursor_and_oob_invalid_request(tmp_path: Path) -> None:
    mgr = SimpleNamespace(
        get_all_status=lambda: [
            {"name": "alpha", "status": "connected"},
            {"name": "beta", "status": "connected"},
        ],
        get_all_tools=lambda: {},
        get_server_config=lambda _name: None,
        get_client=lambda _name: None,
    )
    svc = _make_service(tmp_path, mcp_manager=mgr)
    session = _DummySession()

    for bad_cursor in ("²", " 0", "0 ", "", "-1", "abc", "1.5"):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_mcp_status_list({"cursor": bad_cursor}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == f"invalid cursor: {bad_cursor}"

    for non_str in (0, True, ["0"]):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_mcp_status_list({"cursor": non_str}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as oob_exc:
        await svc.handle_mcp_status_list({"cursor": "3"}, session)  # type: ignore[arg-type]
    assert oob_exc.value.code == INVALID_REQUEST
    assert oob_exc.value.message == "cursor 3 exceeds total MCP servers 2"

    clamped = await svc.handle_mcp_status_list({"limit": 0}, session)  # type: ignore[arg-type]
    assert [item["name"] for item in clamped["data"]] == ["alpha"]
    assert clamped["nextCursor"] == "1"

    for bad_limit in (-1, True, False, "1"):
        with pytest.raises(JsonRpcError) as lim_exc:
            await svc.handle_mcp_status_list({"limit": bad_limit}, session)  # type: ignore[arg-type]
        assert lim_exc.value.code == INVALID_PARAMS

    # When mcp_manager is None (total == 0), mcp_processor.rs:552-564 still validates cursor and bounds.
    empty_svc = _make_service(tmp_path / "empty", mcp_manager=None)
    with pytest.raises(JsonRpcError) as empty_bad:
        await empty_svc.handle_mcp_status_list({"cursor": "bad"}, session)  # type: ignore[arg-type]
    assert empty_bad.value.code == INVALID_REQUEST
    assert empty_bad.value.message == "invalid cursor: bad"

    with pytest.raises(JsonRpcError) as empty_oob:
        await empty_svc.handle_mcp_status_list({"cursor": "1"}, session)  # type: ignore[arg-type]
    assert empty_oob.value.code == INVALID_REQUEST
    assert empty_oob.value.message == "cursor 1 exceeds total MCP servers 0"


# ---------------------------------------------------------------------------
# 3. review/start (codex-rs turn_processor.rs:426-435)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_review_start_thread_id_error_codes_and_casing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()

    for missing_or_non_str in (None, 123, True, ["tid"]):
        params: dict[str, Any] = {"target": {"type": "uncommittedChanges"}}
        if missing_or_non_str is not None:
            params["threadId"] = missing_or_non_str
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_review_start(params, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_PARAMS
        assert exc.value.message == "threadId is required"

    for blank_tid in ("", "   ", "\t\n"):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_review_start(
                {"threadId": blank_tid, "target": {"type": "uncommittedChanges"}},
                session,  # type: ignore[arg-type]
            )
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == "invalid thread id: threadId must not be empty"

    with pytest.raises(JsonRpcError) as bad_id_exc:
        await svc.handle_review_start(
            {"threadId": "missing-thread-id", "target": {"type": "uncommittedChanges"}},
            session,  # type: ignore[arg-type]
        )
    assert bad_id_exc.value.code == INVALID_REQUEST
    assert bad_id_exc.value.message.startswith("invalid thread id:")

    missing_id = "conv_missing001"
    with pytest.raises(JsonRpcError) as missing_exc:
        await svc.handle_review_start(
            {"threadId": missing_id, "target": {"type": "uncommittedChanges"}},
            session,  # type: ignore[arg-type]
        )
    assert missing_exc.value.code == INVALID_REQUEST
    assert missing_exc.value.message == f"thread not found: {missing_id}"

    started = await svc.handle_thread_start({"cwd": str(tmp_path / "ws")}, session)  # type: ignore[arg-type]
    archived_tid = started["thread"]["id"]
    await svc.handle_thread_archive({"threadId": archived_tid}, session)  # type: ignore[arg-type]
    with pytest.raises(JsonRpcError) as archived_exc:
        await svc.handle_review_start(
            {"threadId": archived_tid, "target": {"type": "uncommittedChanges"}},
            session,  # type: ignore[arg-type]
        )
    assert archived_exc.value.code == INVALID_REQUEST
    assert archived_exc.value.message == f"thread not found: {archived_tid}"

    def _raise_bad_id(_tid: str) -> Any:
        raise ValueError("malformed uuid")

    monkeypatch.setattr(svc.repository, "get_conversation", _raise_bad_id)
    with pytest.raises(JsonRpcError) as invalid_exc:
        await svc.handle_review_start(
            {"threadId": "not-a-uuid", "target": {"type": "uncommittedChanges"}},
            session,  # type: ignore[arg-type]
        )
    assert invalid_exc.value.code == INVALID_REQUEST
    assert invalid_exc.value.message == "invalid thread id: malformed uuid"
