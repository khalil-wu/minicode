"""Recorded Dynamic timing survives real durable/notification/cancellation boundaries.

Source evidence: output/takeover-20261209/chain-audit/
dynamic-history-timing-source-candidate-01/. No native or remote model is run.
"""
from __future__ import annotations

import asyncio
from contextlib import aclosing
from copy import deepcopy
import json
from types import SimpleNamespace

import httpx
import pytest

from backend.agent.runtime import AgentRuntime
from backend.app_server.service import AppServerService, _transcript_to_turns_with_entries
from backend.config import AgentSettings, AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.openai_adapter import OpenAIAdapter
from backend.memory.settings import MemorySettings
from backend.sdk import SDKSession
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_dynamic_result_formats import ARGUMENTS, SPEC, _frozen_provider_frames
from backend.tools.registry import ToolRegistry


class ReadRPC:
    async def notify(self, _method, _params):
        pass


async def _history(owner, thread_id):
    rpc = ReadRPC()
    return {
        'read': await owner.handle_thread_read({'threadId': thread_id, 'includeTurns': True}, rpc),
        'resume': await owner.handle_thread_resume({'threadId': thread_id}, rpc),
        'turns': await owner.handle_thread_turns_list({'threadId': thread_id, 'itemsView': 'full'}, rpc),
        'items': await owner.handle_thread_items_list({'threadId': thread_id}, rpc),
    }


def _dynamic_consumers(history):
    items = {
        'read': [i for t in history['read']['thread']['turns'] for i in t['items']],
        'resume': [i for t in history['resume']['thread']['turns'] for i in t['items']],
        'turns': [i for t in history['turns']['data'] for i in t['items']],
        'items': [e['item'] for e in history['items']['data']],
    }
    return {name: [i for i in values if i['type'] == 'dynamicToolCall'] for name, values in items.items()}


@pytest.mark.asyncio
@pytest.mark.parametrize('fields,expected', [
    pytest.param({'startedAtMs': 0, 'completedAtMs': 7, 'durationMs': 0}, (0, 7, 0), id='start-and-duration-zero'),
    pytest.param({'startedAtMs': 10, 'completedAtMs': 20, 'durationMs': 5}, (10, 20, 5), id='exact-small-ms-independent-duration'),
    pytest.param({'startedAtMs': 1_796_832_800_010, 'completedAtMs': 1_796_832_800_020, 'durationMs': 23},
                 (1_796_832_800_010, 1_796_832_800_020, 23), id='recorded-duration-is-not-wall-delta'),
    pytest.param({'startedAtMs': 0, 'completedAtMs': 0, 'durationMs': 0}, (0, 0, 0), id='already-optional-api-zero'),
    pytest.param({'startedAtMs': None, 'completedAtMs': None, 'durationMs': None}, (None, None, None), id='explicit-unknown'),
    pytest.param({}, (None, None, None), id='missing-does-not-inherit-message-time'),
    pytest.param({'started_at_ms': 0, 'completed_at_ms': 20, 'duration_ms': 0}, (0, 20, 0), id='projected-snake-zero'),
    pytest.param({'startedAtMs': None, 'started_at_ms': 0, 'completedAtMs': None, 'completed_at_ms': 20,
                  'durationMs': None, 'duration_ms': 0}, (0, 20, 0), id='existing-projector-none-alias-fallback'),
])
async def test_recorded_optional_dynamic_ms_survive_durable_warm_and_cold_apis(tmp_path, monkeypatch, fields, expected):
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    store = tmp_path / 'repository'
    config = AppConfig(llm=LLMSettings(api_key=''), memories=MemorySettings(generate_memories=False, use_memories=False))
    monkeypatch.setattr('backend.config.load_config', lambda **_: config)
    repository = ConversationRepository(base_dir=store)
    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda *_a, **_k: object())
    receipt = {'source': 'controlled optional API records through actual durable repository and warm/cold RPC consumers',
               'inputTiming': deepcopy(fields), 'providerRequests': 0, 'nativeRerun': False}
    try:
        tid = (await service.handle_thread_start({'cwd': str(workspace), 'dynamicTools': [deepcopy(SPEC)]}, ReadRPC()))['thread']['id']
        call = {'id': 'call-read', 'name': 'audit_echo', 'args': deepcopy(ARGUMENTS), 'status': 'completed',
                'summary': 'retained result', 'isError': False, 'dynamicTool': 'audit_echo',
                'dynamicNamespace': None, 'contentItems': [], **fields}
        repository.upsert_transcript_message(tid, {'id': 'owned-user', 'role': 'user', 'content': 'owned timing', 'turn_id': 'owned-turn'})
        repository.upsert_transcript_message(tid, {'id': 'owned-assistant', 'role': 'assistant', 'content': '', 'turn_id': 'owned-turn',
            'timestamp': 1_796_832_900_000, 'terminal_status': 'completed', 'tool_calls': [call],
            'blocks': [{'type': 'tool_call', 'record': deepcopy(call)}]})
        receipt['raw'] = deepcopy(repository.get_conversation(tid).transcript)
        [stored] = [c for m in receipt['raw'] for c in m.get('tool_calls', [])]
        assert stored['dynamicTool'] == 'audit_echo'
        assert 'dynamicNamespace' in stored and stored['dynamicNamespace'] is None
        assert stored['contentItems'] == []
        receipt['warm'] = await _history(service, tid)
        await service.shutdown()
        service = AppServerService(repository=ConversationRepository(base_dir=store), default_workspace=workspace,
                                   llm_factory=lambda *_a, **_k: object())
        receipt['cold'] = await _history(service, tid)
        for temperature in ('warm', 'cold'):
            for name, items in _dynamic_consumers(receipt[temperature]).items():
                assert len(items) == 1
                assert tuple(items[0][k] for k in ('startedAtMs', 'completedAtMs', 'durationMs')) == expected, (temperature, name, items)
                assert items[0]['namespace'] is None and items[0]['tool'] == 'audit_echo'
                assert items[0]['contentItems'] == []
            [entry] = [e for e in receipt[temperature]['items']['data'] if e['item']['type'] == 'dynamicToolCall']
            assert (entry['startedAtMs'], entry['completedAtMs']) == expected[:2]
    finally:
        await service.shutdown()
        (tmp_path / 'timing-record-receipt.json').write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + '\n')


@pytest.mark.asyncio
@pytest.mark.parametrize('namespace_fields', [
    pytest.param({}, id='absent-namespace-stays-absent'),
    pytest.param({'dynamicNamespace': None}, id='explicit-null-namespace-survives'),
    pytest.param({'dynamicNamespace': 'audit_namespace'}, id='named-namespace-survives'),
])
async def test_canonical_dynamic_namespace_and_empty_content_survive_real_writer_and_fresh_readers(
    tmp_path, monkeypatch, namespace_fields,
):
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    store = tmp_path / 'repository'
    namespace = namespace_fields.get('dynamicNamespace')
    name = f'{namespace}__audit_echo' if namespace else 'audit_echo'
    config = AppConfig(llm=LLMSettings(api_key=''), memories=MemorySettings(generate_memories=False, use_memories=False))
    monkeypatch.setattr('backend.config.load_config', lambda **_: config)
    repository = ConversationRepository(base_dir=store)
    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda *_a, **_k: object())
    receipt = {'inputNamespaceFields': deepcopy(namespace_fields), 'nativeRerun': False, 'providerRequests': 0}
    try:
        spec = {**deepcopy(SPEC), 'namespace': namespace} if namespace else deepcopy(SPEC)
        tid = (await service.handle_thread_start({'cwd': str(workspace), 'dynamicTools': [spec]}, ReadRPC()))['thread']['id']
        call = {'id': 'call-read', 'name': name, 'args': {}, 'status': 'failed', 'summary': 'Tool call interrupted.',
                'isError': True, 'dynamicTool': 'audit_echo', 'contentItems': [], **namespace_fields,
                'startedAtMs': 10, 'completedAtMs': 20, 'durationMs': 0}
        repository.upsert_transcript_message(tid, {'id': 'owned-assistant', 'role': 'assistant', 'content': '',
            'turn_id': 'owned-turn', 'terminal_status': 'interrupted', 'tool_calls': [call],
            'blocks': [{'type': 'tool_call', 'record': deepcopy(call)}]})
        await service.shutdown()
        service = AppServerService(repository=ConversationRepository(base_dir=store), default_workspace=workspace,
                                   llm_factory=lambda *_a, **_k: object())
        receipt['freshRaw'] = deepcopy(service.repository.get_conversation(tid).transcript)
        [stored] = [c for m in receipt['freshRaw'] for c in m.get('tool_calls', [])]
        assert stored['dynamicTool'] == 'audit_echo' and stored['contentItems'] == []
        assert ('dynamicNamespace' in stored) == ('dynamicNamespace' in namespace_fields)
        assert stored.get('dynamicNamespace') == namespace
        receipt['cold'] = await _history(service, tid)
        for items in _dynamic_consumers(receipt['cold']).values():
            assert len(items) == 1
            assert items[0]['namespace'] == namespace and items[0]['tool'] == 'audit_echo'
            assert items[0]['contentItems'] == [] and items[0]['aggregatedOutput'] == 'Tool call interrupted.'
            assert (items[0]['startedAtMs'], items[0]['completedAtMs'], items[0]['durationMs']) == (10, 20, 0)
    finally:
        await service.shutdown()
        (tmp_path / 'canonical-dynamic-payload-receipt.json').write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + '\n')


async def _send_pending_provider_stream(writer, reader, frames, gate):
    parts = [f'data: {json.dumps(frame)}\n\n'.encode() for frame in frames]
    prefix_count = next(i + 1 for i, frame in enumerate(frames) if frame['type'] == 'response.function_call_arguments.done')
    writer.write(f'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {sum(map(len, parts))}\r\nConnection: close\r\n\r\n'.encode())
    writer.write(b''.join(parts[:prefix_count]))
    await writer.drain()
    released = asyncio.create_task(gate.wait())
    closed = asyncio.create_task(reader.read())
    try:
        done, _ = await asyncio.wait((released, closed), return_when=asyncio.FIRST_COMPLETED)
        if closed in done:
            return
        writer.write(b''.join(parts[prefix_count:]))
        await writer.drain()
    finally:
        released.cancel()
        closed.cancel()
        await asyncio.gather(released, closed, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize('mode,start_seconds,advance_seconds', [
    pytest.param('completed', 0.0, 0.005, id='committed-start-zero-retained'),
    pytest.param('cancel-completion-notify', 1_796_832_800.0, 0.0, id='duration-zero-durable-before-cancelled-notify'),
    pytest.param('cancel-pending-provider', 1_796_832_800.0, 0.005, id='cancel-before-output-item-done'),
    pytest.param('cancel-start-notify', 1_796_832_800.0, 0.005, id='real-pending-cancel-finalizer-cold-restore'),
])
async def test_real_dynamic_timing_is_durable_before_started_completed_and_pending_cancel_notifications(
    tmp_path, monkeypatch, mode, start_seconds, advance_seconds,
):
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    store = tmp_path / 'repository'
    repository = ConversationRepository(base_dir=store)
    runtime = AgentRuntime(metrics_file=tmp_path / 'runtime/metrics.jsonl', enable_lease_heartbeat=False)
    monkeypatch.setattr('backend.agent.runtime.default_runtime', lambda: runtime)
    monkeypatch.setattr('backend.services.tool_registry_factory.build_tool_registry', lambda *_a, **_k: ToolRegistry())
    clock = SimpleNamespace(seconds=start_seconds)
    monkeypatch.setattr('backend.app_server.turn_bridge.time', SimpleNamespace(time=lambda: clock.seconds))
    started, release_started, start_returned = asyncio.Event(), asyncio.Event(), asyncio.Event()
    announcement_consumed = asyncio.Event()
    completed, release_completed, provider_gate = asyncio.Event(), asyncio.Event(), asyncio.Event()
    notifications, requests, frames_seen, dynamic_requests, sdk_events, writes = [], [], [], [], [], []
    receipt = {'mode': mode, 'remoteRequests': False, 'nativeRerun': False,
               'controlledWallClock': {'startSeconds': start_seconds, 'advanceSeconds': advance_seconds}}

    class RPC:
        async def notify(self, method, params):
            notifications.append({'method': method, 'params': deepcopy(params)})
            item = params.get('item', {})
            if item.get('type') != 'dynamicToolCall':
                return
            fresh = ConversationRepository(base_dir=store)
            raw = deepcopy(fresh.get_conversation(params['threadId']).transcript)
            [call] = [c for m in raw for c in m.get('tool_calls', []) if c['id'] == item['id']]
            assert call['dynamicTool'] == item['tool']
            assert 'dynamicNamespace' in call and call['dynamicNamespace'] == item['namespace']
            if method == 'item/started' and not started.is_set():
                assert call['startedAtMs'] == item['startedAtMs']
                turns, entries = _transcript_to_turns_with_entries(raw, active_turn_ids={params['turnId']},
                    dynamic_tool_identities={'audit_echo': (None, 'audit_echo')})
                receipt['beforeStartedNotify'] = {'raw': raw, 'item': deepcopy(item), 'turns': turns, 'entries': entries}
                [restored] = [i for t in turns for i in t['items'] if i['type'] == 'dynamicToolCall']
                assert restored == item
                started.set()
                await release_started.wait()
                start_returned.set()
            elif method == 'item/completed':
                assert tuple(call[k] for k in ('startedAtMs', 'completedAtMs', 'durationMs')) == tuple(
                    item[k] for k in ('startedAtMs', 'completedAtMs', 'durationMs'))
                assert call['contentItems'] == item['contentItems']
                turns, entries = _transcript_to_turns_with_entries(raw, active_turn_ids={params['turnId']})
                [restored] = [i for t in turns for i in t['items'] if i['type'] == 'dynamicToolCall']
                assert restored == item
                receipt['beforeCompletedNotify'] = {'raw': raw, 'item': deepcopy(item), 'turns': turns, 'entries': entries}
                completed.set()
                await release_completed.wait()

        async def send_request(self, method, params, **kwargs):
            dynamic_requests.append({'method': method, 'params': deepcopy(params), **kwargs})
            assert method == 'item/tool/call'
            assert start_returned.is_set()
            return {'success': True, 'contentItems': [{'type': 'inputText', 'text': 'Owned local dynamic response'}]}

    query = SDKSession.query

    async def observed_query(owner, message, **kwargs):
        async with aclosing(query(owner, message, **kwargs)) as events:
            async for event in events:
                sdk_events.append({'type': event.type, 'data': deepcopy(event.data)})
                yield event
                if event.type == 'tool_call' and event.data.get('streaming_announcement'):
                    announcement_consumed.set()

    monkeypatch.setattr(SDKSession, 'query', observed_query)
    upsert = ConversationRepository.upsert_transcript_message

    def observed_upsert(owner, thread_id, message):
        result = upsert(owner, thread_id, message)
        writes.append({'threadId': thread_id, 'input': deepcopy(message)})
        return result

    monkeypatch.setattr(ConversationRepository, 'upsert_transcript_message', observed_upsert)

    async def respond(request, reader, writer):
        requests.append({'method': request.method, 'path': request.path, 'body': deepcopy(request.body)})
        assert request.method == 'POST' and request.path == '/v1/responses' and len(requests) <= 2
        frames = _frozen_provider_frames(len(requests))
        frames_seen.append(deepcopy(frames))
        if mode == 'cancel-pending-provider':
            await _send_pending_provider_stream(writer, reader, frames, provider_gate)
        else:
            await send_sse(writer, frames)

    service, adapter, task = None, None, None
    try:
        async with http_endpoint(respond) as endpoint:
            settings = LLMSettings(provider='custom', model='gpt-5.5', api_key='owned-local-fixture',
                base_url=endpoint.url + '/v1', wire_api='responses', proxy_mode='direct', responses_websocket=False)
            config = AppConfig(llm=settings, agent=AgentSettings(code_mode_only=False, max_iterations=3),
                memories=MemorySettings(generate_memories=False, use_memories=False))
            monkeypatch.setattr('backend.config.load_config', lambda **_: config)
            async with httpx.AsyncClient(trust_env=False) as client:
                adapter = OpenAIAdapter(settings, http_client=client)
                service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda *_a, **_k: adapter)
                rpc = RPC()
                tid = (await service.handle_thread_start({'cwd': str(workspace), 'approvalPolicy': 'never',
                    'sandbox': 'danger-full-access', 'dynamicTools': [deepcopy(SPEC)]}, rpc))['thread']['id']
                turn_id = (await service.handle_turn_start({'threadId': tid, 'input': [
                    {'type': 'text', 'text': 'Call registered audit_echo'}]}, rpc))['turn']['id']
                task = service._active_turns[(tid, turn_id)].task
                if mode == 'cancel-pending-provider':
                    # Wait for the bridge to consume the pre-dispatch SDK event
                    # while the HTTP fixture withholds response.output_item.done.
                    release_started.set()
                    await asyncio.wait_for(announcement_consumed.wait(), 8)
                else:
                    await asyncio.wait_for(started.wait(), 8)
                clock.seconds += advance_seconds
                if mode in {'cancel-pending-provider', 'cancel-start-notify'}:
                    release_completed.set()
                    receipt['interruptAck'] = await asyncio.wait_for(service.handle_turn_interrupt(
                        {'threadId': tid, 'turnId': turn_id}, ReadRPC()), 8)
                else:
                    release_started.set()
                    await asyncio.wait_for(start_returned.wait(), 8)
                    await asyncio.wait_for(completed.wait(), 8)
                    boundary = AppServerService(repository=ConversationRepository(base_dir=store), default_workspace=workspace,
                                               llm_factory=lambda *_a, **_k: adapter)
                    try:
                        receipt['blockedCompletedCold'] = await _history(boundary, tid)
                    finally:
                        await boundary.shutdown()
                    expected = receipt['beforeCompletedNotify']['item']
                    assert all(items == [expected] for items in _dynamic_consumers(receipt['blockedCompletedCold']).values())
                    if mode == 'cancel-completion-notify':
                        receipt['interruptAck'] = await asyncio.wait_for(service.handle_turn_interrupt(
                            {'threadId': tid, 'turnId': turn_id}, ReadRPC()), 8)
                    else:
                        release_completed.set()
                await asyncio.wait_for(task, 8)
                receipt['finalRaw'] = deepcopy(repository.get_conversation(tid).transcript)
                receipt['warmHistory'] = await _history(service, tid)
                await service.shutdown()
                service = AppServerService(repository=ConversationRepository(base_dir=store), default_workspace=workspace,
                                           llm_factory=lambda *_a, **_k: adapter)
                receipt['coldHistory'] = await _history(service, tid)
                await service.shutdown()
                service = None
                await adapter.aclose()
                adapter = None
        receipt['endpointClosed'] = all(request.closed for request in endpoint.requests)
        receipt['fixtureErrors'] = [str(error) for error in endpoint.errors]
    finally:
        release_started.set()
        release_completed.set()
        provider_gate.set()
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if service is not None:
            await service.shutdown()
        if adapter is not None:
            await adapter.aclose()
        runtime.close(release_lease=True)
        receipt.update({'rpcNotifications': notifications, 'dynamicRequests': dynamic_requests,
                        'sdkEvents': sdk_events, 'httpRequests': requests, 'providerFrames': frames_seen, 'repositoryWrites': writes})
        (tmp_path / 'dynamic-timing-receipt.json').write_text(json.dumps(receipt, ensure_ascii=False, indent=2, default=str) + '\n')

    starts = [n['params']['item'] for n in notifications if n['method'] == 'item/started' and n['params']['item']['type'] == 'dynamicToolCall']
    finishes = [n['params']['item'] for n in notifications if n['method'] == 'item/completed' and n['params']['item']['type'] == 'dynamicToolCall']
    assert receipt['endpointClosed'] and receipt['fixtureErrors'] == []
    if mode == 'cancel-pending-provider':
        assert not starts and not finishes and not dynamic_requests and len(requests) == 1
        assert not [e for e in sdk_events if e['type'] == 'tool_result']
        assert not any(write['input'].get('tool_calls') for write in writes)
        for temperature in ('warmHistory', 'coldHistory'):
            assert not any(_dynamic_consumers(receipt[temperature]).values())
        return
    assert len(starts) == len(finishes) == 1 and completed.is_set()
    [expected] = finishes
    assert starts[0]['arguments'] == expected['arguments'] == ARGUMENTS
    assert all(call['args'] == ARGUMENTS for w in writes for call in w['input'].get('tool_calls', []))
    assert all(start['startedAtMs'] == expected['startedAtMs'] == int(start_seconds * 1000) for start in starts)
    assert expected['completedAtMs'] == int((start_seconds + advance_seconds) * 1000)
    assert expected['durationMs'] == int((start_seconds + advance_seconds) * 1000) - int(start_seconds * 1000)
    for temperature in ('warmHistory', 'coldHistory'):
        assert all(items == [expected] for items in _dynamic_consumers(receipt[temperature]).values())
        [entry] = [e for e in receipt[temperature]['items']['data'] if e['item']['type'] == 'dynamicToolCall']
        assert (entry['startedAtMs'], entry['completedAtMs']) == (expected['startedAtMs'], expected['completedAtMs'])
    if mode == 'cancel-start-notify':
        assert len(starts) == 1 and not dynamic_requests and len(requests) == 1
        assert not [e for e in sdk_events if e['type'] == 'tool_result']
        assert expected['status'] == 'failed' and expected['contentItems'] == []
        assert expected['aggregatedOutput'] == 'Tool call interrupted.'
    else:
        assert len(dynamic_requests) == 1 and dynamic_requests[0]['params']['arguments'] == ARGUMENTS
        assert len([e for e in sdk_events if e['type'] == 'tool_result']) == 1
        assert len(requests) == (2 if mode == 'completed' else 1)
        assert expected['status'] == 'completed' and expected['success'] is True
