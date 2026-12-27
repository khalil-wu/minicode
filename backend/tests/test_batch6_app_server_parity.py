"""Batch 6 parity tests for B5-DISPATCH-001 GC safety and codex-rs RPC error/validation parity."""
from __future__ import annotations

import asyncio
import gc
from pathlib import Path
import sys
from types import SimpleNamespace
from typing import Any
import warnings

import pytest

from backend.app_server import extended_handlers as eh
from backend.app_server.protocol import INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import ActiveTurn
from backend.conversations.repository import ConversationRepository
from backend.services import bedrock_service


class _DummySession:
    def __init__(self) -> None:
        self._closed = False
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


def _make_dispatch_service() -> AppServerService:
    svc = AppServerService.__new__(AppServerService)
    svc._post_turn_dispatch_tasks = {}
    svc._sessions = set()
    svc._thread_subscribers = {}
    svc._queued_messages = {}
    svc._active_turns = {}
    svc.repository = SimpleNamespace(
        is_live_ephemeral=lambda _tid: False,
        store_instance_id=lambda: "store-b6-dispatch",
        get_conversation=lambda _tid: None,
    )
    return svc


# ---------------------------------------------------------------------------
# 1. B5-DISPATCH-001 (service.py:8630-8636) closed-loop GC & replacement safety
# ---------------------------------------------------------------------------

def test_post_turn_dispatch_generator_exit_after_loop_close_has_no_unraisable_warning() -> None:
    svc = _make_dispatch_service()
    session = _DummySession()
    captured: list[Any] = []
    old_hook = sys.unraisablehook

    def _capture(unraisable: Any) -> None:
        captured.append(unraisable)

    sys.unraisablehook = _capture
    try:
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            loop = asyncio.new_event_loop()
            try:
                async def _schedule() -> None:
                    svc._schedule_post_turn_dispatch("tid-dispatch-1", session=session)  # type: ignore[arg-type]
                    # Do NOT yield past await asyncio.sleep(0) so _dispatch is suspended in its try block
                    # when the loop closes, triggering GeneratorExit in its finally block.
                    assert "tid-dispatch-1" in svc._post_turn_dispatch_tasks

                loop.run_until_complete(_schedule())
            finally:
                loop.close()
            del loop
            gc.collect()
    finally:
        sys.unraisablehook = old_hook

    assert captured == [], f"Unexpected unraisable exceptions: {captured!r}"
    assert not any("RuntimeError" in str(w.message) for w in caught)


@pytest.mark.asyncio
async def test_post_turn_dispatch_finally_does_not_clobber_replacement_task() -> None:
    svc = _make_dispatch_service()
    session = _DummySession()
    svc._schedule_post_turn_dispatch("tid-dispatch-2", session=session)  # type: ignore[arg-type]
    old_task = svc._post_turn_dispatch_tasks["tid-dispatch-2"]
    sentinel = asyncio.create_task(asyncio.sleep(60))
    try:
        svc._post_turn_dispatch_tasks["tid-dispatch-2"] = sentinel
        old_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await old_task
        assert svc._post_turn_dispatch_tasks.get("tid-dispatch-2") is sentinel
    finally:
        sentinel.cancel()
        try:
            await sentinel
        except asyncio.CancelledError:
            pass


# ---------------------------------------------------------------------------
# 2. thread/queue/list invalid cursor -> INVALID_REQUEST (thread_queue_processor.rs:103-109)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_thread_queue_list_invalid_cursor_matches_codex_rs() -> None:
    svc = AppServerService.__new__(AppServerService)
    svc._queued_messages = {
        "t-q": [{"id": f"q-{i}", "input": [{"type": "text", "text": f"msg {i}"}]} for i in range(5)]
    }

    async def _req_thread(_params: dict[str, Any], *, persisted_for: str = "") -> str:
        assert persisted_for == "queued submissions"
        return "t-q"

    async def _noop_merge(_tid: str) -> None:
        return None

    svc._require_existing_thread = _req_thread  # type: ignore[method-assign]
    svc._merge_shared_durable_queue_for_thread_async = _noop_merge  # type: ignore[method-assign]
    session = _DummySession()

    for bad_cursor in ("abc", "-1", " 2", "", "1.5"):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_thread_queue_list({"threadId": "t-q", "cursor": bad_cursor}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == f"invalid queue pagination cursor: {bad_cursor}"

    with pytest.raises(JsonRpcError) as non_str:
        await svc.handle_thread_queue_list({"threadId": "t-q", "cursor": 12}, session)  # type: ignore[arg-type]
    assert non_str.value.code == INVALID_PARAMS

    # Shared helper must remain INVALID_PARAMS for other callers.
    with pytest.raises(JsonRpcError) as shared_exc:
        eh._parse_offset_cursor("abc")
    assert shared_exc.value.code == INVALID_PARAMS

    ok = await svc.handle_thread_queue_list({"threadId": "t-q", "cursor": "2", "limit": 2}, session)  # type: ignore[arg-type]
    assert [item["id"] for item in ok["data"]] == ["q-2", "q-3"]
    assert ok["nextCursor"] == "4"


# ---------------------------------------------------------------------------
# 3. account/bedrock/* parity (bedrock_setup.rs:106-108, bedrock_gov_cloud.rs:23,45,64)
# ---------------------------------------------------------------------------

class _BedrockHarness(eh.AppServerExtendedHandlersMixin):
    def __init__(self, tmp_path: Path) -> None:
        self.default_workspace = tmp_path


@pytest.mark.asyncio
async def test_account_bedrock_rpc_parity(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    harness = _BedrockHarness(tmp_path)
    session = _DummySession()

    # Blank profile string -> INVALID_REQUEST with exact upstream message (bedrock_setup.rs:106-108).
    for blank in ("", "   "):
        with pytest.raises(JsonRpcError) as exc:
            await harness.handle_account_bedrock_setup(
                {"type": "profile", "profile": blank, "region": "us-east-1"},
                session,  # type: ignore[arg-type]
            )
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == "AWS profile name must not be empty."

    # Missing / non-string profile -> INVALID_PARAMS (schema/deserialization error).
    for bad in (None, 123):
        with pytest.raises(JsonRpcError) as exc:
            await harness.handle_account_bedrock_setup(
                {"type": "profile", "profile": bad, "region": "us-east-1"},
                session,  # type: ignore[arg-type]
            )
        assert exc.value.code == INVALID_PARAMS

    # checkGovCloudRequirements errors -> INTERNAL_ERROR (bedrock_gov_cloud.rs:23,45,64).
    monkeypatch.setattr(
        bedrock_service,
        "bedrock_gov_cloud_check",
        lambda: (_ for _ in ()).throw(ValueError("Amazon Bedrock endpoint has no valid hostname")),
    )
    with pytest.raises(JsonRpcError) as gc_exc:
        await harness.handle_account_bedrock_check_gov_cloud_requirements({}, session)  # type: ignore[arg-type]
    assert gc_exc.value.code == INTERNAL_ERROR
    assert gc_exc.value.message == "Amazon Bedrock endpoint has no valid hostname"

    # discover payload shape parity (v2/bedrock.rs:14-44).
    monkeypatch.setattr(
        bedrock_service,
        "discover_bedrock_for_account",
        lambda: {
            "profiles": [{"name": "eng", "region": "us-east-1"}, {"name": "   ", "region": None}],
            "environmentCredentials": [
                {"type": "bedrock_api_key", "region": "us-west-2"},
                {"type": "accessKeys", "region": None},
            ],
        },
    )
    discovered = await harness.handle_account_bedrock_discover({}, session)  # type: ignore[arg-type]
    assert discovered == {
        "profiles": [{"name": "eng", "region": "us-east-1"}],
        "environmentCredentials": [
            {"type": "bedrockApiKey", "region": "us-west-2"},
            {"type": "accessKeys", "region": None},
        ],
    }


# ---------------------------------------------------------------------------
# 4. config/batchWrite error codes & edits validation (config_processor.rs:947-953)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_config_batch_write_error_codes_match_codex_rs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from backend import config as backend_config

    settings_file = tmp_path / "settings.json"
    settings_file.write_text("{}", encoding="utf-8")
    monkeypatch.setattr(backend_config, "SETTINGS_FILE", settings_file)

    ws = tmp_path / "ws"
    ws.mkdir()
    svc = AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=ws)
    session = _DummySession()

    # Non-list edits -> INVALID_PARAMS.
    for bad_edits in (None, "not-a-list", {"keyPath": "model", "value": "x"}):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_config_batch_write({"cwd": str(ws), "edits": bad_edits}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_PARAMS
        assert exc.value.message == "edits must be an array"

    # Empty edits -> INVALID_REQUEST + configValidationError.
    with pytest.raises(JsonRpcError) as empty_exc:
        await svc.handle_config_batch_write({"cwd": str(ws), "edits": []}, session)  # type: ignore[arg-type]
    assert empty_exc.value.code == INVALID_REQUEST
    assert empty_exc.value.data["configWriteErrorCode"] == "configValidationError"

    # Unsupported filePath -> INVALID_REQUEST + configPathNotFound.
    with pytest.raises(JsonRpcError) as path_exc:
        await svc.handle_config_batch_write(
            {
                "cwd": str(ws),
                "filePath": str(tmp_path / "unknown.toml"),
                "edits": [{"keyPath": "model", "value": "gpt-5.4"}],
            },
            session,  # type: ignore[arg-type]
        )
    assert path_exc.value.code == INVALID_REQUEST
    assert path_exc.value.data["configWriteErrorCode"] == "configPathNotFound"

    # Version conflict -> INVALID_REQUEST + configVersionConflict (preserving "version mismatch" text).
    with pytest.raises(JsonRpcError) as ver_exc:
        await svc.handle_config_batch_write(
            {
                "cwd": str(ws),
                "expectedVersion": "stale-version",
                "reloadUserConfig": False,
                "edits": [{"keyPath": "model", "value": "gpt-5.4"}],
            },
            session,  # type: ignore[arg-type]
        )
    assert ver_exc.value.code == INVALID_REQUEST
    assert "version mismatch" in ver_exc.value.message
    assert ver_exc.value.data["configWriteErrorCode"] == "configVersionConflict"

    # Unsupported mergeStrategy -> INVALID_REQUEST + configValidationError.
    with pytest.raises(JsonRpcError) as strat_exc:
        await svc.handle_config_batch_write(
            {
                "cwd": str(ws),
                "reloadUserConfig": False,
                "edits": [{"keyPath": "model", "value": "gpt-5.4", "mergeStrategy": "append"}],
            },
            session,  # type: ignore[arg-type]
        )
    assert strat_exc.value.code == INVALID_REQUEST
    assert strat_exc.value.data["configWriteErrorCode"] == "configValidationError"


# ---------------------------------------------------------------------------
# 5. turn/start, turn/steer, turn/interrupt parity (turn_processor.rs)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_turn_start_steer_interrupt_error_parity(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    svc = AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=ws)
    session = _DummySession()
    svc._sessions.add(session)  # type: ignore[arg-type]

    started = await svc.handle_thread_start({"cwd": str(ws)}, session)  # type: ignore[arg-type]
    tid = started["thread"]["id"]

    # turn/start empty toolOutput.name -> INVALID_REQUEST with exact message (turn_processor.rs:568-570).
    with pytest.raises(JsonRpcError) as tool_exc:
        await svc.handle_turn_start(
            {"threadId": tid, "input": [], "toolOutput": {"name": "   ", "output": "ok"}},
            session,  # type: ignore[arg-type]
        )
    assert tool_exc.value.code == INVALID_REQUEST
    assert tool_exc.value.message == "`toolOutput.name` must not be empty"

    # turn/steer on review / compact turns -> INVALID_REQUEST + TurnError data (turn_processor.rs:1152-1192).
    for kind in ("review", "compact"):
        turn_id = f"turn-{kind}-1"
        active = ActiveTurn(tid, turn_id, asyncio.Event(), task_kind=kind, accepting_steer=False)
        svc._active_turns[(tid, turn_id)] = active
        try:
            with pytest.raises(JsonRpcError) as steer_exc:
                await svc.handle_turn_steer(
                    {"threadId": tid, "expectedTurnId": turn_id, "input": "follow-up"},
                    session,  # type: ignore[arg-type]
                )
            assert steer_exc.value.code == INVALID_REQUEST
            expected_msg = f"cannot steer a {kind} turn"
            assert steer_exc.value.message == expected_msg
            assert steer_exc.value.data == {
                "message": expected_msg,
                "codexErrorInfo": {"activeTurnNotSteerable": {"turnKind": kind}},
            }
        finally:
            svc._active_turns.pop((tid, turn_id), None)

    # turn/interrupt with empty turnId on unloaded thread -> INVALID_REQUEST (turn_processor.rs:1473).
    with pytest.raises(JsonRpcError) as int_exc:
        await svc.handle_turn_interrupt({"threadId": "missing-thread-id", "turnId": ""}, session)  # type: ignore[arg-type]
    assert int_exc.value.code == INVALID_REQUEST
    assert int_exc.value.message == "thread not found: missing-thread-id"
