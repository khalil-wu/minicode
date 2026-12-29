from __future__ import annotations

import asyncio
import base64
import json
from http import HTTPStatus
from typing import Any
from urllib.parse import urlsplit

import pytest
from websockets.asyncio.server import serve
from websockets.datastructures import Headers
from websockets.http11 import Response as WsResponse

from backend.app_server.service import AppServerService
from backend.application_network import ApplicationNetworkDenied
from backend.conversations.repository import ConversationRepository
from backend.realtime.protocol import Start
from backend.realtime.runtime import (
    SIDEBAND_RECONNECT_MAX_DELAY_SECONDS,
    RealtimeRuntime,
    _sideband_reconnect_delay,
)
from backend.realtime.transport import RealtimeConfig
from backend.tests.support.app_server_session import RecordingSession


async def _until(predicate, *, timeout: float = 10.0) -> None:
    async with asyncio.timeout(timeout):
        while not predicate():
            await asyncio.sleep(0.01)


@pytest.mark.asyncio
async def test_core018_v2_speech_started_sends_upstream_conversation_item_truncate(tmp_path, monkeypatch):
    received_from_client: list[dict[str, Any]] = []
    server_socket_ready = asyncio.Event()
    server_socket_holder: dict[str, Any] = {}

    async def _ws_handler(socket):
        server_socket_holder["ws"] = socket
        server_socket_ready.set()
        async for raw in socket:
            msg = json.loads(raw)
            received_from_client.append(msg)

    async with serve(_ws_handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        base_url = f"http://127.0.0.1:{port}/v1"

        repo = ConversationRepository(str(tmp_path / "rt_v2.db"))
        service = AppServerService(repository=repo, default_workspace=tmp_path)
        sess = RecordingSession()
        conv = repo.create_conversation(title="rt-v2", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))

        rt_cfg = RealtimeConfig(base_url=base_url, headers={"Authorization": "Bearer test"}, version="v2")
        monkeypatch.setattr(service, "_build_realtime_config_for_thread", lambda _rec: rt_cfg)

        await service.handle_thread_realtime_start(
            {"threadId": conv.id, "outputModality": "audio", "version": "v2", "includeStartupContext": False},
            sess,
        )
        await asyncio.wait_for(server_socket_ready.wait(), timeout=5.0)
        ws = server_socket_holder["ws"]
        await _until(lambda: any(m.get("type") == "session.update" for m in received_from_client))

        # 1) Matching item_id: two 480-sample frames @ 24kHz -> 40ms
        pcm_20ms_b64 = base64.b64encode(b"\x00\x00" * 480).decode("ascii")
        for _ in range(2):
            await ws.send(json.dumps({
                "type": "response.output_audio.delta",
                "item_id": "item_match",
                "delta": pcm_20ms_b64,
                "sample_rate": 24000,
                "channels": 1,
                "samples_per_channel": 480,
            }))
        await ws.send(json.dumps({"type": "input_audio_buffer.speech_started", "item_id": "item_match"}))
        await _until(lambda: any(m.get("type") == "conversation.item.truncate" for m in received_from_client))
        trunc1 = [m for m in received_from_client if m.get("type") == "conversation.item.truncate"]
        assert trunc1 == [{
            "type": "conversation.item.truncate",
            "item_id": "item_match",
            "content_index": 0,
            "audio_end_ms": 40,
        }]
        # Local frontend interruption notification still forwarded
        await _until(lambda: any(
            method == "thread/realtime/itemAdded" and params.get("item", {}).get("type") == "input_audio_buffer.speech_started"
            for method, params in sess.notifications
        ))

        # 2) Omitted item_id + base64 PCM decoded duration fallback (no samples_per_channel)
        for _ in range(2):
            await ws.send(json.dumps({
                "type": "response.audio.delta",
                "item_id": "item_pcm",
                "delta": pcm_20ms_b64,
                "sample_rate": 24000,
                "channels": 1,
            }))
        await ws.send(json.dumps({"type": "input_audio_buffer.speech_started"}))
        await _until(lambda: len([m for m in received_from_client if m.get("type") == "conversation.item.truncate"]) == 2)
        trunc2 = [m for m in received_from_client if m.get("type") == "conversation.item.truncate"][-1]
        assert trunc2 == {
            "type": "conversation.item.truncate",
            "item_id": "item_pcm",
            "content_index": 0,
            "audio_end_ms": 40,
        }

        # 3) Switching item_id resets accumulator to new item
        await ws.send(json.dumps({
            "type": "response.output_audio.delta",
            "item_id": "item_old",
            "delta": pcm_20ms_b64,
            "samples_per_channel": 480,
        }))
        await ws.send(json.dumps({
            "type": "response.output_audio.delta",
            "item_id": "item_new",
            "delta": pcm_20ms_b64,
            "samples_per_channel": 480,
        }))
        await ws.send(json.dumps({"type": "input_audio_buffer.speech_started", "item_id": "item_new"}))
        await _until(lambda: len([m for m in received_from_client if m.get("type") == "conversation.item.truncate"]) == 3)
        assert [m for m in received_from_client if m.get("type") == "conversation.item.truncate"][-1]["audio_end_ms"] == 20

        # 4) Mismatched item_id, post-response.done, and empty audio MUST NOT send truncate
        await ws.send(json.dumps({
            "type": "response.output_audio.delta",
            "item_id": "item_wrong",
            "delta": pcm_20ms_b64,
            "samples_per_channel": 480,
        }))
        await ws.send(json.dumps({"type": "input_audio_buffer.speech_started", "item_id": "different_item"}))
        await ws.send(json.dumps({"type": "input_audio_buffer.speech_started"}))  # state already consumed by take()

        await ws.send(json.dumps({
            "type": "response.output_audio.delta",
            "item_id": "item_done",
            "delta": pcm_20ms_b64,
            "samples_per_channel": 480,
        }))
        await ws.send(json.dumps({"type": "response.done"}))
        await ws.send(json.dumps({"type": "input_audio_buffer.speech_started", "item_id": "item_done"}))

        # FIFO barrier: send text to server after all no-truncate events
        await service.handle_thread_realtime_append_text({"threadId": conv.id, "text": "barrier", "role": "user"}, sess)
        await _until(lambda: any(m.get("type") == "conversation.item.create" for m in received_from_client))
        assert len([m for m in received_from_client if m.get("type") == "conversation.item.truncate"]) == 3

        await service.handle_thread_realtime_stop({"threadId": conv.id}, sess)


def test_core019_sideband_reconnect_backoff_schedule():
    assert _sideband_reconnect_delay(1) == pytest.approx(0.2)
    assert _sideband_reconnect_delay(2) == pytest.approx(0.4)
    assert _sideband_reconnect_delay(3) == pytest.approx(0.8)
    assert _sideband_reconnect_delay(4) == pytest.approx(1.6)
    assert _sideband_reconnect_delay(5) == pytest.approx(3.2)
    assert _sideband_reconnect_delay(6) == pytest.approx(SIDEBAND_RECONNECT_MAX_DELAY_SECONDS)
    assert _sideband_reconnect_delay(10) == pytest.approx(SIDEBAND_RECONNECT_MAX_DELAY_SECONDS)


@pytest.mark.asyncio
async def test_core019_v3_existing_call_detach_vs_ordinary_ws_session_close(tmp_path, monkeypatch):
    conn_records: list[dict[str, Any]] = []

    async def _ws_handler(socket):
        rec = {"path": urlsplit(socket.request.path).path, "messages": [], "closed": asyncio.Event()}
        conn_records.append(rec)
        try:
            if rec["path"] == "/v1/live":
                first = json.loads(await socket.recv())
                rec["messages"].append(first)
                await socket.send(json.dumps({"type": "session.started", "session": {"id": "ws-v3-sess"}}))
            async for raw in socket:
                rec["messages"].append(json.loads(raw))
        finally:
            rec["closed"].set()

    async with serve(_ws_handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        base_url = f"http://127.0.0.1:{port}/v1"
        repo = ConversationRepository(str(tmp_path / "rt_v3_detach.db"))
        service = AppServerService(repository=repo, default_workspace=tmp_path)
        sess = RecordingSession()
        rt_cfg = RealtimeConfig(base_url=base_url, headers={"Authorization": "Bearer test"}, version="v3")
        monkeypatch.setattr(service, "_build_realtime_config_for_thread", lambda _rec: rt_cfg)

        # Control 1: ordinary V3 websocket stop MUST send session.close
        conv_ws = repo.create_conversation(title="ws-v3", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
        await service.handle_thread_realtime_start(
            {"threadId": conv_ws.id, "outputModality": "audio", "version": "v3", "includeStartupContext": False},
            sess,
        )
        await _until(lambda: any(m == "thread/realtime/started" and p.get("threadId") == conv_ws.id for m, p in sess.notifications))
        await service.handle_thread_realtime_stop({"threadId": conv_ws.id}, sess)
        await asyncio.wait_for(conn_records[0]["closed"].wait(), timeout=5.0)
        assert any(msg.get("type") == "session.close" for msg in conn_records[0]["messages"])

        # Case 2: V3 existingCall stop MUST detach ONLY (NO session.close!)
        conv_ex = repo.create_conversation(title="ex-v3", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
        await service.handle_thread_realtime_start(
            {
                "threadId": conv_ex.id,
                "outputModality": "audio",
                "version": "v3",
                "includeStartupContext": False,
                "transport": {"type": "existingCall", "callId": "frontend-call-fixture"},
            },
            sess,
        )
        await _until(lambda: any(m == "thread/realtime/started" and p.get("threadId") == conv_ex.id for m, p in sess.notifications))
        await service.handle_thread_realtime_stop({"threadId": conv_ex.id}, sess)
        await asyncio.wait_for(conn_records[1]["closed"].wait(), timeout=5.0)
        assert conn_records[1]["path"] == "/v1/live/frontend-call-fixture"
        assert not any(msg.get("type") == "session.close" for msg in conn_records[1]["messages"])


@pytest.mark.asyncio
async def test_core019_v3_existing_call_transient_1011_reconnects_preserves_pending_and_transcripts(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.realtime.runtime.SIDEBAND_RECONNECT_BASE_DELAY_SECONDS", 0.08)

    connections: list[dict[str, Any]] = []
    first_dropped = asyncio.Event()
    second_connected = asyncio.Event()

    async def _ws_handler(socket):
        idx = len(connections)
        rec = {"path": urlsplit(socket.request.path).path, "messages": [], "closed": asyncio.Event()}
        connections.append(rec)
        try:
            if idx == 0:
                await socket.send(json.dumps({"type": "input_transcript.added", "item": {"text": "hello "}}))
                await asyncio.sleep(0.02)
                await socket.close(code=1011, reason="transient server restart")
                first_dropped.set()
            else:
                second_connected.set()
                async for raw in socket:
                    rec["messages"].append(json.loads(raw))
                    if len(rec["messages"]) == 2:
                        await socket.send(json.dumps({"type": "input_transcript.added", "item": {"text": "world"}}))
                        await socket.send(json.dumps({"type": "turn.done", "turn": {"role": "user", "transcript": "hello world"}}))
        finally:
            rec["closed"].set()

    async with serve(_ws_handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        base_url = f"http://127.0.0.1:{port}/v1"
        repo = ConversationRepository(str(tmp_path / "rt_v3_reconn.db"))
        service = AppServerService(repository=repo, default_workspace=tmp_path)
        sess = RecordingSession()
        rt_cfg = RealtimeConfig(base_url=base_url, headers={"Authorization": "Bearer test"}, version="v3")
        monkeypatch.setattr(service, "_build_realtime_config_for_thread", lambda _rec: rt_cfg)

        conv = repo.create_conversation(title="reconn-v3", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
        await service.handle_thread_realtime_start(
            {
                "threadId": conv.id,
                "outputModality": "audio",
                "version": "v3",
                "includeStartupContext": False,
                "transport": {"type": "existingCall", "callId": "call-transient-1011"},
            },
            sess,
        )
        await asyncio.wait_for(first_dropped.wait(), timeout=5.0)
        await asyncio.sleep(0.01)

        # During reconnect window: still active, NO closed/error emitted, outbound text & speech queue cleanly
        status = await service.handle_thread_realtime_status({"threadId": conv.id}, sess)
        assert status["active"] is True
        assert not any(m in {"thread/realtime/closed", "thread/realtime/error"} for m, _ in sess.notifications)

        await service.handle_thread_realtime_append_text(
            {"threadId": conv.id, "text": "queued-context", "role": "developer"},
            sess,
        )
        await service.handle_thread_realtime_append_speech(
            {"threadId": conv.id, "text": "queued-speech"},
            sess,
        )

        # Second connection attaches to same call_id and receives queued messages in FIFO order
        await asyncio.wait_for(second_connected.wait(), timeout=5.0)
        await _until(lambda: len(connections) >= 2 and len(connections[1]["messages"]) >= 2)
        assert connections[0]["path"] == "/v1/live/call-transient-1011"
        assert connections[1]["path"] == "/v1/live/call-transient-1011"
        assert connections[1]["messages"][0]["content"][0]["text"] == "queued-context"
        assert connections[1]["messages"][1]["channel"] == "speakable"
        assert connections[1]["messages"][1]["content"][0]["text"] == "queued-speech"
        # No duplicate started notifications
        assert len([m for m, _ in sess.notifications if m == "thread/realtime/started"]) == 1
        # Transcript preserved across reconnect
        await _until(lambda: any(
            m == "thread/realtime/transcript/done" and p.get("text") == "hello world"
            for m, p in sess.notifications
        ))

        await service.handle_thread_realtime_stop({"threadId": conv.id}, sess)
        await asyncio.wait_for(connections[1]["closed"].wait(), timeout=5.0)
        assert not any(msg.get("type") == "session.close" for msg in connections[1]["messages"])


@pytest.mark.asyncio
@pytest.mark.parametrize("end_status", [HTTPStatus.NOT_FOUND, HTTPStatus.GONE])
async def test_core019_v3_existing_call_404_and_410_terminate_cleanly_without_error(tmp_path, monkeypatch, end_status):
    monkeypatch.setattr("backend.realtime.runtime.SIDEBAND_RECONNECT_BASE_DELAY_SECONDS", 0.03)
    attempts = 0

    def _process_request(_connection, _request):
        nonlocal attempts
        attempts += 1
        if attempts >= 2:
            return WsResponse(int(end_status), end_status.phrase, Headers(), b"call ended")
        return None

    async def _ws_handler(socket):
        await asyncio.sleep(0.01)
        await socket.close(code=1011, reason="call ended on upstream")

    async with serve(_ws_handler, "127.0.0.1", 0, process_request=_process_request) as server:
        port = server.sockets[0].getsockname()[1]
        base_url = f"http://127.0.0.1:{port}/v1"
        repo = ConversationRepository(str(tmp_path / f"rt_v3_{int(end_status)}.db"))
        service = AppServerService(repository=repo, default_workspace=tmp_path)
        sess = RecordingSession()
        rt_cfg = RealtimeConfig(base_url=base_url, headers={}, version="v3")
        monkeypatch.setattr(service, "_build_realtime_config_for_thread", lambda _rec: rt_cfg)

        conv = repo.create_conversation(title="ended", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
        await service.handle_thread_realtime_start(
            {
                "threadId": conv.id,
                "outputModality": "audio",
                "version": "v3",
                "includeStartupContext": False,
                "transport": {"type": "existingCall", "callId": "call-ended"},
            },
            sess,
        )
        await _until(lambda: any(m == "thread/realtime/closed" for m, _ in sess.notifications))
        closed_events = [p for m, p in sess.notifications if m == "thread/realtime/closed"]
        assert closed_events[-1]["reason"] == "transport_closed"
        assert not any(m == "thread/realtime/error" for m, _ in sess.notifications)
        status = await service.handle_thread_realtime_status({"threadId": conv.id}, sess)
        assert status["active"] is False
        assert attempts == 2


@pytest.mark.asyncio
async def test_core019_v3_existing_call_policy_denial_does_not_reconnect_and_stop_cancels_backoff(tmp_path, monkeypatch):
    # 1) Network policy denial mid-stream terminates with error and zero reconnects
    emitted: list[dict[str, Any]] = []
    committed: list[dict[str, Any]] = []
    reconnect_calls = 0

    class _PolicyFailSocket:
        async def recv(self):
            raise ApplicationNetworkDenied("policy_revoked")

        async def close(self, code: int = 1000, reason: str = ""):
            return None

    rt = RealtimeRuntime(
        RealtimeConfig("http://127.0.0.1:1/v1", {}, version="v3"),
        Start(
            threadId="t_pol",
            outputModality="audio",
            version="v3",
            includeStartupContext=False,
            transport={"type": "existingCall", "callId": "call-pol"},
        ),
        emit=lambda payload: asyncio.sleep(0, result=emitted.append(payload)),
        commit=lambda item: asyncio.sleep(0, result=committed.append(item)),
        delegate=lambda *_a: asyncio.sleep(0, result=False),
        record_tail=lambda *_a: asyncio.sleep(0),
        track_admission=lambda _t: None,
        startup_context="",
        active_changed=lambda: None,
    )

    async def _fake_open():
        rt.connection.socket = _PolicyFailSocket()
        return rt.connection

    async def _fake_reconnect():
        nonlocal reconnect_calls
        reconnect_calls += 1

    monkeypatch.setattr(rt.connection, "open", _fake_open)
    monkeypatch.setattr(rt.connection, "reconnect_sideband", _fake_reconnect)
    rt.launch()
    await _until(lambda: any(ev.get("type") == "thread/realtime/closed" for ev in emitted))
    assert reconnect_calls == 0
    assert any(ev.get("type") == "thread/realtime/error" for ev in emitted)
    assert emitted[-1]["reason"] == "error"

    # 2) User stop during backoff cancels cleanly without attempting reconnect
    monkeypatch.setattr("backend.realtime.runtime.SIDEBAND_RECONNECT_BASE_DELAY_SECONDS", 5.0)
    emitted2: list[dict[str, Any]] = []
    reconnect_calls2 = 0
    drop_fired = asyncio.Event()

    class _DropSocket:
        async def recv(self):
            drop_fired.set()
            raise ConnectionResetError("transient reset")

        async def close(self, code: int = 1000, reason: str = ""):
            return None

    rt2 = RealtimeRuntime(
        RealtimeConfig("http://127.0.0.1:1/v1", {}, version="v3"),
        Start(
            threadId="t_stop_backoff",
            outputModality="audio",
            version="v3",
            includeStartupContext=False,
            transport={"type": "existingCall", "callId": "call-backoff"},
        ),
        emit=lambda payload: asyncio.sleep(0, result=emitted2.append(payload)),
        commit=lambda _item: asyncio.sleep(0),
        delegate=lambda *_a: asyncio.sleep(0, result=False),
        record_tail=lambda *_a: asyncio.sleep(0),
        track_admission=lambda _t: None,
        startup_context="",
        active_changed=lambda: None,
    )

    async def _fake_open2():
        rt2.connection.socket = _DropSocket()
        return rt2.connection

    async def _fake_reconnect2():
        nonlocal reconnect_calls2
        reconnect_calls2 += 1

    monkeypatch.setattr(rt2.connection, "open", _fake_open2)
    monkeypatch.setattr(rt2.connection, "reconnect_sideband", _fake_reconnect2)
    rt2.launch()
    await asyncio.wait_for(drop_fired.wait(), timeout=2.0)
    await asyncio.sleep(0.02)
    await asyncio.wait_for(rt2.aclose(), timeout=2.0)
    assert reconnect_calls2 == 0
    assert emitted2[-1]["type"] == "thread/realtime/closed"
    assert emitted2[-1]["reason"] == "requested"
