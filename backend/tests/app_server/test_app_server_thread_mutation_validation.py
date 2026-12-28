"""Batch 10 parity tests for codex-rs thread RPC contracts.

Covers:
1. thread/read readState always serialized (null when ineligible/unavailable)
2. thread/archive validation, loaded-state teardown, {} response, post-response notification
3. thread/unarchive validation, {"thread": ...} response with status, post-response notification
4. thread/name/set validation (empty name, archived), {} response, post-response notification
5. thread/fork experimentalPredictionMode / experimentalDisablePredictionMcp guards
6. thread/unsubscribe status & validation contract
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError, JsonRpcSession
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


class _QueueTransport:
    def __init__(self) -> None:
        self.incoming: asyncio.Queue[str | None] = asyncio.Queue()
        self.outgoing: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.all_messages: list[dict[str, Any]] = []

    async def read_message(self) -> str | None:
        return await self.incoming.get()

    async def write_message(self, message: str) -> None:
        parsed = json.loads(message)
        self.all_messages.append(parsed)
        await self.outgoing.put(parsed)

    async def close(self) -> None:
        pass


class _RpcHarness:
    def __init__(self, service: AppServerService) -> None:
        self.transport = _QueueTransport()
        self.session = JsonRpcSession(self.transport)
        service.bind(self.session)
        self._task = asyncio.create_task(self.session.serve_forever())
        self._next_id = 1

    async def init(self) -> None:
        await self.rpc("initialize", {"clientInfo": {"name": "test", "version": "1.0"}})
        await self.transport.incoming.put(json.dumps({"jsonrpc": "2.0", "method": "initialized", "params": {}}))
        await asyncio.sleep(0.01)

    async def rpc(self, method: str, params: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        req_id = self._next_id
        self._next_id += 1
        await self.transport.incoming.put(
            json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        )
        deadline = asyncio.get_running_loop().time() + 5.0
        while True:
            remaining = max(0.05, deadline - asyncio.get_running_loop().time())
            msg = await asyncio.wait_for(self.transport.outgoing.get(), timeout=remaining)
            if msg.get("id") == req_id:
                if "error" in msg:
                    raise AssertionError(f"RPC {method} failed: {msg['error']}")
                return req_id, msg["result"]

    async def wait_for_notification(self, method: str, *, after_index: int = 0) -> tuple[int, dict[str, Any]]:
        deadline = asyncio.get_running_loop().time() + 5.0
        while asyncio.get_running_loop().time() < deadline:
            for idx in range(after_index, len(self.transport.all_messages)):
                msg = self.transport.all_messages[idx]
                if msg.get("method") == method:
                    return idx, msg
            await asyncio.sleep(0.005)
        raise AssertionError(f"Timed out waiting for notification {method}")

    async def close(self) -> None:
        await self.transport.incoming.put(None)
        await self._task


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    return AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=ws)


# ---------------------------------------------------------------------------
# 1. thread/read readState always serialized as object or null
#    (codex-rs protocol/v2/thread.rs:1771-1776, thread_read_state.rs:17-63)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_read_always_serializes_read_state_null_when_ineligible(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()
    ws = str(svc.default_workspace)

    # Eligible durable user thread has non-null readState.
    user_rec = svc.repository.create_conversation(
        title="User Thread",
        workspace_root=ws,
        execution_cwd=ws,
        thread_source="user",
    )
    user_res = await svc.handle_thread_read({"threadId": user_rec.id}, session)  # type: ignore[arg-type]
    assert "readState" in user_res
    assert isinstance(user_res["readState"], dict)
    assert "revision" in user_res["readState"]

    # Non-ephemeral ineligible threads must still emit explicit "readState": None.
    cli_rec = svc.repository.create_conversation(
        title="CLI Thread",
        workspace_root=ws,
        execution_cwd=ws,
        thread_source="cli",
    )
    cli_res = await svc.handle_thread_read({"threadId": cli_rec.id}, session)  # type: ignore[arg-type]
    assert "readState" in cli_res
    assert cli_res["readState"] is None

    side_rec = svc.repository.create_conversation(
        title="Side Thread",
        workspace_root=ws,
        execution_cwd=ws,
        conversation_type="side_chat",
        thread_source="user",
    )
    side_res = await svc.handle_thread_read({"threadId": side_rec.id}, session)  # type: ignore[arg-type]
    assert "readState" in side_res
    assert side_res["readState"] is None

    sub_rec = svc.repository.create_conversation(
        title="Subagent Thread",
        workspace_root=ws,
        execution_cwd=ws,
        parent_conversation_id=user_rec.id,
        thread_source="user",
    )
    sub_res = await svc.handle_thread_read({"threadId": sub_rec.id}, session)  # type: ignore[arg-type]
    assert "readState" in sub_res
    assert sub_res["readState"] is None

    # Ephemeral loaded thread also emits explicit "readState": None.
    eph = await svc.handle_thread_start({"cwd": ws, "ephemeral": True}, session)  # type: ignore[arg-type]
    eph_res = await svc.handle_thread_read({"threadId": eph["thread"]["id"]}, session)  # type: ignore[arg-type]
    assert "readState" in eph_res
    assert eph_res["readState"] is None


# ---------------------------------------------------------------------------
# 2 & 3. thread/archive & thread/unarchive parity
#    (codex-rs thread_processor.rs:721-740, 861-884, 1192-1215, 1834-1915, 2221-2258;
#     protocol/v2/thread.rs:723, 1200-1202)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_archive_and_unarchive_validation_shapes_and_ordering(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    rpc = _RpcHarness(svc)
    try:
        await rpc.init()
        ws = str(svc.default_workspace)

        for handler, expected_missing in (
            (svc.handle_thread_archive, "no rollout found for thread id "),
            (svc.handle_thread_unarchive, "no archived rollout found for thread id "),
        ):
            for bad in (None, 123, True, ["conv_abc"]):
                params = {} if bad is None else {"threadId": bad}
                with pytest.raises(JsonRpcError) as exc:
                    await handler(params, rpc.session)  # type: ignore[arg-type]
                assert exc.value.code == INVALID_PARAMS

            for blank in ("", "   "):
                with pytest.raises(JsonRpcError) as exc:
                    await handler({"threadId": blank}, rpc.session)
                assert exc.value.code == INVALID_REQUEST
                assert exc.value.message == "invalid session id: threadId must not be empty"

            with pytest.raises(JsonRpcError) as malformed:
                await handler({"threadId": "../escape"}, rpc.session)
            assert malformed.value.code == INVALID_REQUEST
            assert malformed.value.message == "invalid session id: ../escape"

            missing_uuid = "11111111-2222-3333-4444-555555555555"
            with pytest.raises(JsonRpcError) as missing:
                await handler({"threadId": missing_uuid}, rpc.session)
            assert missing.value.code == INVALID_REQUEST
            assert missing.value.message == f"{expected_missing}{missing_uuid}"

        _, started = await rpc.rpc("thread/start", {"cwd": ws})
        tid = started["thread"]["id"]
        assert tid in svc._loaded_threads
        assert svc._thread_subscribers.get(tid)

        mark = len(rpc.transport.all_messages)
        arch_id, arch_res = await rpc.rpc("thread/archive", {"threadId": tid})
        assert arch_res == {}
        notif_idx, notif = await rpc.wait_for_notification("thread/archived", after_index=mark)
        resp_idx = next(i for i, m in enumerate(rpc.transport.all_messages) if m.get("id") == arch_id)
        assert resp_idx < notif_idx
        assert notif["params"] == {"threadId": tid}

        # Archiving clears loaded state, subscribers, and status cache.
        assert tid not in svc._loaded_threads
        assert tid not in svc._thread_subscribers
        assert tid not in svc._thread_status_cache
        _, read_after_arch = await rpc.rpc("thread/read", {"threadId": tid})
        assert read_after_arch["thread"]["status"] == {"type": "notLoaded"}

        mark = len(rpc.transport.all_messages)
        unarch_id, unarch_res = await rpc.rpc("thread/unarchive", {"threadId": tid})
        assert "thread" in unarch_res
        assert unarch_res["thread"]["id"] == tid
        assert unarch_res["thread"]["archived"] is False
        assert unarch_res["thread"]["status"] == {"type": "notLoaded"}
        notif_idx, notif = await rpc.wait_for_notification("thread/unarchived", after_index=mark)
        resp_idx = next(i for i, m in enumerate(rpc.transport.all_messages) if m.get("id") == unarch_id)
        assert resp_idx < notif_idx
        assert notif["params"] == {"threadId": tid}
    finally:
        await rpc.close()


# ---------------------------------------------------------------------------
# 4. thread/name/set validation, {} response, post-response notification
#    (codex-rs thread_processor.rs:763-780, 1973-2003; protocol/v2/thread.rs:818;
#     core/src/util.rs:90-97)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_name_set_validation_empty_response_and_ordering(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    rpc = _RpcHarness(svc)
    try:
        await rpc.init()
        ws = str(svc.default_workspace)

        for bad in (None, 123, True):
            params: dict[str, Any] = {"name": "Valid"} if bad is None else {"threadId": bad, "name": "Valid"}
            with pytest.raises(JsonRpcError) as exc:
                await svc.handle_thread_name_set(params, rpc.session)
            assert exc.value.code == INVALID_PARAMS

        with pytest.raises(JsonRpcError) as blank_tid:
            await svc.handle_thread_name_set({"threadId": "   ", "name": "Valid"}, rpc.session)
        assert blank_tid.value.code == INVALID_REQUEST
        assert blank_tid.value.message == "invalid thread id: threadId must not be empty"

        with pytest.raises(JsonRpcError) as bad_tid:
            await svc.handle_thread_name_set({"threadId": "../bad", "name": "Valid"}, rpc.session)
        assert bad_tid.value.code == INVALID_REQUEST
        assert bad_tid.value.message == "invalid thread id: ../bad"

        _, started = await rpc.rpc("thread/start", {"cwd": ws})
        tid = started["thread"]["id"]

        for bad_name in (None, 42, True):
            params = {"threadId": tid} if bad_name is None else {"threadId": tid, "name": bad_name}
            with pytest.raises(JsonRpcError) as exc:
                await svc.handle_thread_name_set(params, rpc.session)
            assert exc.value.code == INVALID_PARAMS

        for empty_name in ("", "   ", "\t\n"):
            with pytest.raises(JsonRpcError) as exc:
                await svc.handle_thread_name_set({"threadId": tid, "name": empty_name}, rpc.session)
            assert exc.value.code == INVALID_REQUEST
            assert exc.value.message == "thread name must not be empty"

        missing_uuid = "11111111-2222-3333-4444-555555555555"
        with pytest.raises(JsonRpcError) as missing_exc:
            await svc.handle_thread_name_set({"threadId": missing_uuid, "name": "Valid"}, rpc.session)
        assert missing_exc.value.code == INVALID_REQUEST
        assert missing_exc.value.message == f"thread not found: {missing_uuid}"

        mark = len(rpc.transport.all_messages)
        req_id, result = await rpc.rpc("thread/name/set", {"threadId": tid, "name": "  Trimmed Title  "})
        assert result == {}
        notif_idx, notif = await rpc.wait_for_notification("thread/name/updated", after_index=mark)
        resp_idx = next(i for i, m in enumerate(rpc.transport.all_messages) if m.get("id") == req_id)
        assert resp_idx < notif_idx
        assert notif["params"] == {"threadId": tid, "threadName": "Trimmed Title"}

        _, read_res = await rpc.rpc("thread/read", {"threadId": tid})
        assert read_res["thread"]["name"] == "Trimmed Title"

        # Archived threads cannot be renamed (include_archived=false upstream).
        await rpc.rpc("thread/archive", {"threadId": tid})
        with pytest.raises(JsonRpcError) as archived_exc:
            await svc.handle_thread_name_set({"threadId": tid, "name": "After Archive"}, rpc.session)
        assert archived_exc.value.code == INVALID_REQUEST
        assert archived_exc.value.message == f"thread not found: {tid}"
    finally:
        await rpc.close()


# ---------------------------------------------------------------------------
# 5. thread/fork experimentalPredictionMode guards
#    (codex-rs thread_processor.rs:5318-5348, 5388-5393)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_fork_prediction_mode_guards(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()
    ws = str(svc.default_workspace)
    started = await svc.handle_thread_start({"cwd": ws}, session)  # type: ignore[arg-type]
    tid = started["thread"]["id"]

    for bad_flag in ("true", 1):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_thread_fork({"threadId": tid, "experimentalPredictionMode": bad_flag}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_PARAMS
        with pytest.raises(JsonRpcError) as exc2:
            await svc.handle_thread_fork({"threadId": tid, "experimentalDisablePredictionMcp": bad_flag}, session)  # type: ignore[arg-type]
        assert exc2.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as disable_without_mode:
        await svc.handle_thread_fork({"threadId": tid, "experimentalDisablePredictionMcp": True}, session)  # type: ignore[arg-type]
    assert disable_without_mode.value.code == INVALID_REQUEST
    assert (
        disable_without_mode.value.message
        == "`experimentalDisablePredictionMcp` requires `experimentalPredictionMode: true`"
    )

    with pytest.raises(JsonRpcError) as with_override:
        await svc.handle_thread_fork(
            {"threadId": tid, "experimentalPredictionMode": True, "ephemeral": True, "model": "gpt-5"},
            session,  # type: ignore[arg-type]
        )
    assert with_override.value.code == INVALID_REQUEST
    assert (
        with_override.value.message
        == "`experimentalPredictionMode` cannot be combined with configuration overrides"
    )

    with pytest.raises(JsonRpcError) as with_cfg:
        await svc.handle_thread_fork(
            {"threadId": tid, "experimentalPredictionMode": True, "ephemeral": True, "config": {"foo": "bar"}},
            session,  # type: ignore[arg-type]
        )
    assert with_cfg.value.code == INVALID_REQUEST
    assert (
        with_cfg.value.message
        == "`experimentalPredictionMode` cannot be combined with configuration overrides"
    )

    with pytest.raises(JsonRpcError) as non_eph:
        await svc.handle_thread_fork(
            {"threadId": tid, "experimentalPredictionMode": True, "ephemeral": False},
            session,  # type: ignore[arg-type]
        )
    assert non_eph.value.code == INVALID_REQUEST
    assert non_eph.value.message == "`experimentalPredictionMode` requires `ephemeral: true`"

    for cutoff in ({"path": "/some/rollout.jsonl"}, {"lastTurnId": "t1"}, {"beforeTurnId": "t1"}):
        with pytest.raises(JsonRpcError) as bad_cutoff:
            await svc.handle_thread_fork(
                {"threadId": tid, "experimentalPredictionMode": True, "ephemeral": True, **cutoff},
                session,  # type: ignore[arg-type]
            )
        assert bad_cutoff.value.code == INVALID_REQUEST
        assert (
            bad_cutoff.value.message
            == "`experimentalPredictionMode` requires a thread id without a path or turn cutoff"
        )

    # Paginated ephemeral forks require excludeTurns: true (thread_processor.rs:5481-5485).
    with pytest.raises(JsonRpcError) as need_exclude:
        await svc.handle_thread_fork(
            {
                "threadId": tid,
                "experimentalPredictionMode": True,
                "ephemeral": True,
                "config": {"thread_unload_delay_secs": 30},
            },
            session,  # type: ignore[arg-type]
        )
    assert need_exclude.value.code == INVALID_REQUEST
    assert need_exclude.value.message == "ephemeral paginated thread/fork requires `excludeTurns: true`"

    # config.thread_unload_delay_secs is allowed with experimentalPredictionMode + ephemeral + excludeTurns.
    forked = await svc.handle_thread_fork(
        {
            "threadId": tid,
            "experimentalPredictionMode": True,
            "ephemeral": True,
            "excludeTurns": True,
            "config": {"thread_unload_delay_secs": 30},
        },
        session,  # type: ignore[arg-type]
    )
    assert forked["thread"]["ephemeral"] is True
    assert forked["thread"]["forkedFromId"] == tid


# ---------------------------------------------------------------------------
# 6. thread/unsubscribe status & validation contract
#    (codex-rs thread_processor.rs:610-617, 1152-1179; protocol/v2/thread.rs:747-758)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_unsubscribe_status_and_validation(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()
    other = _DummySession()
    ws = str(svc.default_workspace)

    with pytest.raises(JsonRpcError) as missing:
        await svc.handle_thread_unsubscribe({}, session)  # type: ignore[arg-type]
    assert missing.value.code == INVALID_REQUEST

    with pytest.raises(JsonRpcError) as bad:
        await svc.handle_thread_unsubscribe({"threadId": "bad"}, session)  # type: ignore[arg-type]
    assert bad.value.code == INVALID_REQUEST
    assert bad.value.message.startswith("invalid thread id: ")

    assert await svc.handle_thread_unsubscribe(
        {"threadId": "00000000-0000-0000-0000-000000000000"}, session  # type: ignore[arg-type]
    ) == {"status": "notLoaded"}

    started = await svc.handle_thread_start({"cwd": ws}, session)  # type: ignore[arg-type]
    tid = started["thread"]["id"]

    assert await svc.handle_thread_unsubscribe({"threadId": tid}, other) == {"status": "notSubscribed"}  # type: ignore[arg-type]
    assert await svc.handle_thread_unsubscribe({"threadId": tid}, session) == {"status": "unsubscribed"}  # type: ignore[arg-type]
    assert await svc.handle_thread_unsubscribe({"threadId": tid}, session) == {"status": "notSubscribed"}  # type: ignore[arg-type]

    unloaded_rec = svc.repository.create_conversation(
        title="Unloaded",
        workspace_root=ws,
        execution_cwd=ws,
    )
    assert await svc.handle_thread_unsubscribe({"threadId": unloaded_rec.id}, session) == {"status": "notLoaded"}  # type: ignore[arg-type]
