"""Real cancellation ownership boundaries with unwrapped SDK/HTTP consumers.

Source and causal evidence: output/takeover-20261209/chain-audit/
cancellation-owner-source-candidate-01/. Existing Dynamic/cleanup tests remain
unchanged; these regressions cover the event-to-task and consumer-close races.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
import json
import logging
from types import SimpleNamespace

import httpx
import pytest

from backend import sdk as sdk_module
from backend.agent.code_execution_store import CodeExecutionStore
from backend.agent.first_byte_waiter import ProviderSteerWake, wait_for_provider_event
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.app_server.service import AppServerService, _transcript_to_turns_with_entries
from backend.config import AgentSettings, AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.openai_adapter import OpenAIAdapter
from backend.memory.settings import MemorySettings
from backend.sdk import SDKSession
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_dynamic_result_formats import SPEC, _frozen_provider_frames
from backend.tests.app_server.test_app_server_dynamic_history_timing import ReadRPC, _history, _dynamic_consumers
from backend.tools.registry import ToolRegistry


@pytest.mark.asyncio
@pytest.mark.parametrize('mode', [
    'event-cancel-only', 'task-cancel-only',
    'event-then-task-cancel-during-reader-drain',
    'event-then-two-task-cancels-during-reader-drain', 'steer-only',
])
async def test_first_byte_watchers_remain_owned_when_reader_drain_is_interrupted(tmp_path, mode, caplog):
    caplog.set_level(logging.ERROR, logger='asyncio')
    entered, drain_entered, release_drain = asyncio.Event(), asyncio.Event(), asyncio.Event()
    cancel, steer = asyncio.Event(), asyncio.Event()
    owner = set()

    async def reader():
        entered.set()
        try:
            await asyncio.Event().wait()
            yield 'unused'
        finally:
            drain_entered.set()
            await release_drain.wait()

    iterator = reader()
    before = asyncio.all_tasks()
    waiter = asyncio.create_task(wait_for_provider_event(
        iterator, timeout_seconds=None, cancel_event=cancel, owner=owner, steer_event=steer,
    ))
    tasks = set()
    receipt = {'mode': mode, 'usesRealWaiter': True, 'mockedWaiter': False}
    try:
        await asyncio.wait_for(entered.wait(), 2)
        tasks = asyncio.all_tasks() - before

        def role(task):
            if task is waiter:
                return 'waiter'
            coroutine = task.get_coro()
            frame = getattr(coroutine, 'cr_frame', None)
            event = frame.f_locals.get('self') if frame is not None else None
            if event is steer:
                return 'steer-watcher'
            if event is cancel:
                return 'cancel-watcher'
            return 'provider-reader'

        roles = {task: role(task) for task in tasks}
        assert set(roles.values()) == {'waiter', 'steer-watcher', 'cancel-watcher', 'provider-reader'}
        if mode == 'task-cancel-only':
            waiter.cancel()
        elif mode == 'steer-only':
            steer.set()
        else:
            cancel.set()
        await asyncio.wait_for(drain_entered.wait(), 2)
        interrupt_drain = mode.startswith('event-then-')
        if interrupt_drain:
            waiter.cancel()
            if mode == 'event-then-two-task-cancels-during-reader-drain':
                waiter.cancel()
        else:
            release_drain.set()
        expected_error = ProviderSteerWake if mode == 'steer-only' else asyncio.CancelledError
        with pytest.raises(expected_error):
            await waiter
        snapshot = [{'role': roles[task], 'done': task.done(), 'cancelled': task.cancelled(),
                     'cancelling': task.cancelling(), 'retainedInRealOwner': task in owner}
                    for task in tasks]
        receipt['snapshotBeforeReaderRelease'] = snapshot
        [watcher] = [item for item in snapshot if item['role'] == 'steer-watcher']
        assert watcher['done'] or (watcher['cancelling'] > 0 and watcher['retainedInRealOwner'])
        assert all(item['done'] or item['retainedInRealOwner'] for item in snapshot)
        if interrupt_drain:
            [read] = [item for item in snapshot if item['role'] == 'provider-reader']
            assert not read['done'] and read['cancelling'] == 1 and read['retainedInRealOwner']
        release_drain.set()
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 2)
        await asyncio.sleep(0)
        assert all(task.done() for task in tasks)
        assert not owner
        receipt['settledAfterReaderRelease'] = True
        receipt['cleanupOwnerEmpty'] = True
        assert not [record for record in caplog.records if record.name == 'asyncio' and record.levelno >= logging.ERROR]
    finally:
        (tmp_path / 'first-byte-owned-causal-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
        release_drain.set()
        # Failure cleanup runs after the real ownership assertions above.
        for task in tasks | {waiter}:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, waiter, return_exceptions=True)
        await iterator.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize('stop_mode', ['interrupt', 'suspend'])
async def test_unwrapped_real_http_completed_notify_cancel(tmp_path, monkeypatch, caplog, stop_mode):
    await _run_unwrapped_completed_notify(tmp_path, monkeypatch, caplog, stop_mode, query_close_failure=False)


@pytest.mark.asyncio
@pytest.mark.parametrize('stop_mode', ['interrupt', 'suspend'])
async def test_unwrapped_real_http_query_close_error_preserves_sdk_resources_and_terminal(
    tmp_path, monkeypatch, caplog, stop_mode,
):
    await _run_unwrapped_completed_notify(tmp_path, monkeypatch, caplog, stop_mode, query_close_failure=True)


async def _run_unwrapped_completed_notify(tmp_path, monkeypatch, caplog, stop_mode, *, query_close_failure):
    caplog.set_level(logging.ERROR, logger="asyncio")
    original_query = SDKSession.query
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    store = tmp_path / 'repository'
    repository = ConversationRepository(base_dir=store)
    runtime = AgentRuntime(metrics_file=tmp_path / 'runtime/metrics.jsonl', enable_lease_heartbeat=False)
    monkeypatch.setattr('backend.agent.runtime.default_runtime', lambda: runtime)
    monkeypatch.setattr('backend.services.tool_registry_factory.build_tool_registry', lambda *_a, **_k: ToolRegistry())
    clock = SimpleNamespace(seconds=1_796_832_800.0)
    monkeypatch.setattr('backend.app_server.turn_bridge.time', SimpleNamespace(time=lambda: clock.seconds))
    started, release_started, start_returned = asyncio.Event(), asyncio.Event(), asyncio.Event()
    completed, release_completed = asyncio.Event(), asyncio.Event()
    notifications, requests, frames_seen, dynamic_requests = [], [], [], []
    sdk_sessions, closed_code_stores, close_faults = [], [], []
    original_create_session = sdk_module.create_session
    original_code_store_close = CodeExecutionStore.aclose

    def observe_created_session(*args, **kwargs):
        owner = original_create_session(*args, **kwargs)
        sdk_sessions.append(owner)
        return owner

    async def observe_code_store_close(owner, **kwargs):
        result = await original_code_store_close(owner, **kwargs)
        closed_code_stores.append(id(owner))
        return result

    monkeypatch.setattr(sdk_module, 'create_session', observe_created_session)
    monkeypatch.setattr(CodeExecutionStore, 'aclose', observe_code_store_close)
    receipt = {'mode': 'unwrapped-completed-notify-' + stop_mode, 'queryNeverSubstituted': True,
               'controlledQueryCloseFailure': query_close_failure,
               'querySourceFile': original_query.__code__.co_filename,
               'queryFirstLine': original_query.__code__.co_firstlineno,
               'remoteRequests': False, 'nativeRerun': False,
               'controlledWallClock': {'startSeconds': clock.seconds, 'advanceSeconds': 0.0}}

    class RPC:
        async def notify(self, method, params):
            assert SDKSession.query is original_query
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
                [restored] = [i for t in turns for i in t['items'] if i['type'] == 'dynamicToolCall']
                assert restored == item
                receipt['beforeStartedNotify'] = {'raw': raw, 'item': deepcopy(item), 'turns': turns, 'entries': entries}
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
            assert SDKSession.query is original_query
            dynamic_requests.append({'method': method, 'params': deepcopy(params), **kwargs})
            assert method == 'item/tool/call'
            return {'success': True, 'contentItems': [{'type': 'inputText', 'text': 'Owned local dynamic response'}]}

    async def respond(request, reader, writer):
        requests.append({'method': request.method, 'path': request.path, 'body': deepcopy(request.body)})
        assert request.method == 'POST' and request.path == '/v1/responses' and len(requests) == 1
        frames = _frozen_provider_frames(len(requests))
        frames_seen.append(deepcopy(frames))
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
                await asyncio.wait_for(started.wait(), 8)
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
                [sdk_owner] = sdk_sessions
                owned_stores = list(sdk_owner._code_stores.values())
                assert owned_stores
                if query_close_failure:
                    run_context = service._active_turns[(tid, turn_id)].run_context
                    original_environment_close = RunContext.close_environment_snapshots

                    async def controlled_environment_close(owner):
                        await original_environment_close(owner)
                        if owner is run_context and not close_faults:
                            close_faults.append('original environment cleanup returned')
                            raise OSError('controlled query close failure after environment cleanup')

                    monkeypatch.setattr(RunContext, 'close_environment_snapshots', controlled_environment_close)
                if stop_mode == 'interrupt':
                    receipt['interruptAck'] = await asyncio.wait_for(service.handle_turn_interrupt(
                        {'threadId': tid, 'turnId': turn_id}, ReadRPC()), 8)
                else:
                    receipt['suspendAck'] = await asyncio.wait_for(service.handle_turn_suspend_and_shutdown(
                        {'threadId': tid}, rpc), 8)
                    assert receipt['suspendAck'] == {'status': 'suspended', 'turnId': turn_id}
                await asyncio.wait_for(task, 8)
                assert SDKSession.query is original_query
                assert sdk_owner._closed and sdk_owner._active_query_task is None and sdk_owner._active_query_stream is None
                assert sdk_owner._code_stores == {} and sdk_owner._permission_grants == {}
                assert all(id(store) in closed_code_stores and not store.runtimes
                           and store._host_session is None and store._native_host_session is None for store in owned_stores)
                assert not [t for t in sdk_owner.lifecycle_cleanup_tasks | sdk_owner._lifecycle_cleanup_waiters if not t.done()]
                assert sdk_owner._commands is service._background_manager and not sdk_owner._owns_commands
                assert not service._background_manager._shutdown_requested
                assert close_faults == (['original environment cleanup returned'] if query_close_failure else [])
                receipt['sdkResourcesAfterStop'] = {
                    'closed': sdk_owner._closed, 'queryTask': None, 'queryStream': None,
                    'codeStoresCleared': True, 'permissionStoresCleared': True,
                    'originalCodeStoresActuallyClosed': [id(store) for store in owned_stores],
                    'lifecycleCleanupPending': 0, 'borrowedBackgroundManagerRetained': True,
                    'closeFaults': deepcopy(close_faults),
                }
                receipt['finalRaw'] = deepcopy(repository.get_conversation(tid).transcript)
                terminal = [n for n in notifications if n['method'] == 'turn/completed']
                if stop_mode == 'interrupt':
                    assert len(terminal) == 1 and terminal[0]['params']['turn']['status'] == 'interrupted'
                if stop_mode == 'suspend':
                    receipt['suspendedSnapshot'] = deepcopy(repository.get_conversation(tid).context_snapshot)
                    assert receipt['suspendedSnapshot']['app_server_suspended_turn']['turn_id'] == turn_id
                    assert not [n for n in notifications if n['method'] == 'turn/completed']
                receipt['warmHistory'] = await _history(service, tid)
                await service.shutdown()
                assert sdk_owner._commands._shutdown_requested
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
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if service is not None:
            await service.shutdown()
        if adapter is not None:
            await adapter.aclose()
        runtime.close(release_lease=True)
        receipt.update({'rpcNotifications': notifications, 'dynamicRequests': dynamic_requests,
                        'httpRequests': requests, 'providerFrames': frames_seen,
                        'queryIdentityUnchangedThroughTeardown': SDKSession.query is original_query})
        (tmp_path / 'sdk-unwrapped-completion-receipt.json').write_text(json.dumps(receipt, ensure_ascii=False, indent=2, default=str) + '\n')

    starts = [n['params']['item'] for n in notifications if n['method'] == 'item/started' and n['params']['item']['type'] == 'dynamicToolCall']
    finishes = [n['params']['item'] for n in notifications if n['method'] == 'item/completed' and n['params']['item']['type'] == 'dynamicToolCall']
    assert len(starts) == 1 and len(finishes) == 1 and len(dynamic_requests) == 1 and len(requests) == 1
    [expected] = finishes
    assert starts[0]['arguments'] == dynamic_requests[0]['params']['arguments'] == expected['arguments']
    assert all(start['startedAtMs'] == expected['startedAtMs'] == int(clock.seconds * 1000) for start in starts)
    assert expected['completedAtMs'] == int(clock.seconds * 1000) and expected['durationMs'] == 0
    assert expected['status'] == 'completed' and expected['success'] is True
    for temperature in ('warmHistory', 'coldHistory'):
        assert all(items == [expected] for items in _dynamic_consumers(receipt[temperature]).values())
        [entry] = [e for e in receipt[temperature]['items']['data'] if e['item']['type'] == 'dynamicToolCall']
        assert (entry['startedAtMs'], entry['completedAtMs']) == (expected['startedAtMs'], expected['completedAtMs'])
    assert receipt['queryIdentityUnchangedThroughTeardown'] and receipt['endpointClosed'] and receipt['fixtureErrors'] == []
    assert not [record for record in caplog.records if record.name == 'asyncio' and record.levelno >= logging.ERROR]
