"""Real app-server handlers, isolated repository and loopback realtime wire.

Endpoint/config and provider frames are fixtures. Runtime, serializer, history
persistence and websocket transport are production implementations. Reference
expectations are source-derived; this does not execute the Rust service or audio.
"""
from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))


async def until(predicate, timeout=3):
    async with asyncio.timeout(timeout):
        while not predicate():
            await asyncio.sleep(.005)


@asynccontextmanager
async def fixture(task_root, version, transport):
    from websockets.asyncio.server import serve
    from websockets.exceptions import ConnectionClosed
    from backend.app_server.protocol import JsonRpcSession
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.realtime.transport import RealtimeConfig

    state = SimpleNamespace(sockets=[], messages=[], notifications=[])

    async def upstream(socket):
        state.sockets.append(socket)
        try:
            async for raw in socket:
                payload = json.loads(raw)
                state.messages.append(payload)
                if version == 'v3' and payload['type'] == 'session.update':
                    await socket.send(json.dumps({'type': 'session.started', 'session': {'id': 'owned-fixture-session'}}))
        except ConnectionClosed:
            pass

    class NotificationTransport:
        async def write_message(self, message):
            state.notifications.append(json.loads(message))

    async with serve(upstream, '127.0.0.1', 0) as server:
        endpoint = f'http://127.0.0.1:{server.sockets[0].getsockname()[1]}/v1'
        repo = ConversationRepository(task_root / 'conversations')
        record = repo.create_conversation(title='Synthetic realtime audit', workspace_root=str(task_root))
        service = AppServerService(repository=repo, default_workspace=task_root, background_manager=SimpleNamespace())
        # Explicit fixture boundary: no user/provider credentials or config are loaded.
        service._build_realtime_config_for_thread = lambda _record: RealtimeConfig(
            endpoint, {}, version=version, configured=True, startup_context='', proxy_mode='disabled')
        session = JsonRpcSession(NotificationTransport())
        params = {'threadId': record.id, 'outputModality': 'audio', 'version': version,
                  'transport': transport, 'includeStartupContext': False}
        await service.handle_thread_realtime_start(params, session)
        runtime = service.thread_runtime(service._store_id(), record.id).realtime_runtime
        await until(lambda: runtime.started and state.sockets)
        await until(lambda: any(e['method'] == 'thread/realtime/started' for e in state.notifications))
        state.service, state.session, state.runtime, state.repo, state.tid = service, session, runtime, repo, record.id
        try:
            yield state
        finally:
            await service.handle_thread_realtime_stop({'threadId': record.id}, session)


async def boundary(state, name):
    """FIFO provider event plus outbound RPC provides an observed transport barrier."""
    await state.sockets[-1].send(json.dumps({'type': 'conversation.item.created', 'item': {'id': name, 'type': 'probe'}}))
    await until(lambda: any(e['method'] == 'thread/realtime/itemAdded' and e['params']['item'].get('id') == name
                            for e in state.notifications))
    await state.service.handle_thread_realtime_append_text({'threadId': state.tid, 'text': name}, state.session)
    await until(lambda: any(m.get('item', {}).get('content', [{}])[0].get('text') == '[USER] ' + name for m in state.messages))


async def barge_case(task_root, name, *, frames, interrupt, clear=None, expected=None):
    async with fixture(task_root, 'v2', {'type': 'websocket'}) as state:
        for frame in frames:
            await state.sockets[0].send(json.dumps(frame))
        if clear:
            await state.sockets[0].send(json.dumps(clear))
        await state.sockets[0].send(json.dumps(interrupt))
        await boundary(state, name)
        observed = [m for m in state.messages if m['type'] == 'conversation.item.truncate']
        assert observed == []
        assert sum(e['method'] == 'thread/realtime/outputAudio/delta' for e in state.notifications) == len(frames)
        return {'case': name, 'frames': [{k: v for k, v in f.items() if k != 'delta'} for f in frames],
                'interrupt': interrupt, 'reset_event': clear,
                'expected_truncate': expected or [], 'actual_truncate': observed,
                'active_after_barrier': state.runtime.active, 'matches_reference': observed == (expected or [])}


async def stop_case(task_root, name, transport, expect_session_close):
    async with fixture(task_root, 'v3', transport) as state:
        path = state.sockets[0].request.path
        before = len(state.messages)
        await state.service.handle_thread_realtime_stop({'threadId': state.tid}, state.session)
        await until(lambda: state.sockets[0].close_code is not None)
        close_messages = [m for m in state.messages[before:] if m['type'] == 'session.close']
        assert close_messages == [{'type': 'session.close'}]
        assert state.runtime.task.done() and not state.runtime.active
        return {'case': name, 'transport': transport, 'request_path': path,
                'expected_session_close': expect_session_close,
                'actual_session_close': bool(close_messages),
                'socket_closed': state.sockets[0].close_code is not None,
                'expectation_basis': ('normal close writer contract only; not a full Rust stop execution' if expect_session_close else 'actual Rust sideband stop consumer uses close_transport'),
                'matches_reference': bool(close_messages) == expect_session_close}


async def reconnect_case(task_root):
    async with fixture(task_root, 'v3', {'type': 'existingCall', 'callId': 'frontend-call-fixture'}) as state:
        await state.sockets[0].close(code=1011, reason='synthetic transient transport loss')
        await until(lambda: state.runtime.task.done())
        # The reference first retry is 200 ms. The absence is also proved by the
        # production task becoming terminal and emitting closed, not elapsed time alone.
        await asyncio.sleep(.35)
        status = await state.service.handle_thread_realtime_status({'threadId': state.tid}, state.session)
        closed = [e['params'] for e in state.notifications if e['method'] == 'thread/realtime/closed']
        assert len(state.sockets) == 1 and not status['active'] and closed[-1]['reason'] == 'error'
        return {'case': 'v3_existing_call_transient_loss', 'close_code': 1011,
                'connections_observed': len(state.sockets), 'task_terminal': state.runtime.task.done(),
                'active': status['active'], 'closed_reason': closed[-1]['reason'],
                'reference': 'retry the same call after 200 ms; retain transcript and unsent text/handoff',
                'matches_reference': False}


async def main(task_root):
    pcm = base64.b64encode(bytes(960)).decode()
    frame = {'type': 'response.output_audio.delta', 'item_id': 'assistant-a', 'delta': pcm,
             'sample_rate': 24000, 'channels': 1, 'samples_per_channel': 480}
    truncate = {'type': 'conversation.item.truncate', 'item_id': 'assistant-a', 'content_index': 0, 'audio_end_ms': 40}
    rows = []
    rows.append(await barge_case(task_root, 'two_frames_matching_item', frames=[frame, frame],
                                interrupt={'type': 'input_audio_buffer.speech_started', 'item_id': 'assistant-a'}, expected=[truncate]))
    decoded_frame = {k: v for k, v in frame.items() if k != 'samples_per_channel'}
    rows.append(await barge_case(task_root, 'decoded_pcm_without_speech_item', frames=[decoded_frame, decoded_frame],
                                interrupt={'type': 'input_audio_buffer.speech_started'}, expected=[truncate]))
    rows.append(await barge_case(task_root, 'mismatched_item_control', frames=[frame],
                                interrupt={'type': 'input_audio_buffer.speech_started', 'item_id': 'different'}))
    rows.append(await barge_case(task_root, 'completed_audio_control', frames=[frame], clear={'type': 'response.done'},
                                interrupt={'type': 'input_audio_buffer.speech_started'}))
    rows.append(await barge_case(task_root, 'no_audio_control', frames=[], interrupt={'type': 'input_audio_buffer.speech_started'}))
    rows.append(await stop_case(task_root, 'v3_websocket_stop_control', {'type': 'websocket'}, True))
    rows.append(await stop_case(task_root, 'v3_existing_call_detach', {'type': 'existingCall', 'callId': 'frontend-call-fixture'}, False))
    rows.append(await reconnect_case(task_root))
    assert [r['matches_reference'] for r in rows] == [False, False, True, True, True, True, False, False]
    files = ['backend/realtime/runtime.py', 'backend/realtime/transport.py', 'backend/app_server/service.py',
             '.tmp/codex-src/codex-rs/core/src/realtime_conversation.rs',
             '.tmp/codex-src/codex-rs/core/src/realtime_conversation/sideband.rs',
             '.tmp/codex-src/codex-rs/core/src/realtime_conversation/existing_call.rs']
    result = {'cases': rows,
              'scope': 'Actual app-server start/appendText/stop/status handlers, actual isolated repository persistence and runtime/WS transport over loopback. Synthetic endpoint/config/provider frames and notification sink. Reference expected behavior from actual Rust consumers, not executed Rust. No external provider, real audio, browser UI or user configuration/chat touched.',
              'sha256': {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in files}}
    Path(__file__).with_suffix('.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='realtime-lifecycle-', dir=Path(__file__).parent) as temporary:
        os.environ['MINICODE_STATE_ROOT'] = temporary
        asyncio.run(main(Path(temporary)))
